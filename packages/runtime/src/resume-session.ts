/**
 * Starting a project back up, continuing the job a restart left open in it, and closing a job a
 * dead worker left open when a message is about to open a new one. Part of `SingleAgentRuntime`;
 * see `resumeSession` there for why only this continues a job.
 */
import { currentSha } from "@nap/sandbox/git";
import type { JobOutcome } from "@nap/shared/events";
import { foldJobs, unclosedJob } from "@nap/shared/job-state";
import { getLogger } from "@nap/shared/logging";
import { approvedPlanOfJob } from "@nap/shared/plan-mode";
import type { StoredEvent } from "@nap/shared/ports/event-store";
import type { RepositorySource } from "@nap/shared/ports/repository-workspace";
import type { ContinueOptions, ResumeOutcome, TurnOutcome } from "@nap/shared/ports/runtime";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import { closingForNewJob, continuationFor } from "./continue-job.ts";
import { driveJob } from "./job-loop.ts";
import {
  acquire,
  commitMessage,
  finishRepositoryJob,
  photograph,
  prepareRepositoryJob,
  startPreviewAnnouncement,
} from "./project-steps.ts";
import { type JobRun, openScope, type RuntimeCore, type TurnScope } from "./runtime-core.ts";

/**
 * What to say when a project could not be started back up.
 *
 * Names the thing that failed and says the work is still there, because the fear a person has
 * on seeing this is that their project is gone — and it is not: the snapshot is untouched by a
 * sandbox that would not start.
 */
function resumeFailureNotice(error: SandboxError): string {
  return (
    `Couldn't start this project back up: ${error.message}. ` +
    "Nothing has been lost — its files are still saved. Try again in a moment."
  );
}

/**
 * What a person is told when their message closes a job a dead worker left open.
 *
 * Says the work is unchecked and what will check it. It does not promise the work survived: a
 * restore from an older snapshot can have lost some of it, and acquiring the sandbox says so
 * separately. "The next change" rather than "this message", because a message that changes no
 * files runs no checks.
 */
function supersededNotice(objective: string): string {
  return (
    `The interrupted job "${commitMessage(objective)}" was closed so this message could start. ` +
    "Whatever it saved has not been checked; the checks after your next change cover the whole project."
  );
}

/** Somebody asked for this, so it is neither a warning nor an invitation to try again. */
const RESUME_CANCELLED_NOTICE =
  "Stopped starting this project back up. Nothing has been lost — its files are still saved.";

export async function resumeLogged(
  core: RuntimeCore,
  sessionId: string,
  turnId: string,
  options: ContinueOptions,
): Promise<ResumeOutcome> {
  const scope = await openScope(core, sessionId, turnId);

  if (scope === null) {
    getLogger().warn("resume refused: no such session");
    return { ok: false, reason: "internal", message: `unknown session ${sessionId}` };
  }

  const { session, sink, emit } = scope;

  try {
    const acquired = await acquire(core, session, options.signal);

    if (!acquired.ok) {
      // A notice, not a `turn.failed`. No turn ran, so a failed one would put a retry button
      // under a conversation that never happened — and the preview pane reads a sandbox
      // failure as the state of the *last turn*, which nothing here is.
      const cancelled = options.signal?.aborted === true;
      emit(
        "system.notice",
        cancelled
          ? { level: "info", text: RESUME_CANCELLED_NOTICE }
          : { level: "warning", text: resumeFailureNotice(acquired.error) },
      );
      await sink.drain();
      getLogger().warn({ reason: acquired.error.code, cancelled }, "could not resume the project");
      return { ok: false, reason: "sandbox_unavailable", message: acquired.error.message };
    }

    for (const notice of acquired.value.notices) emit("system.notice", notice);

    // Only for a sandbox the log has not announced (`preview-announced.ts`). One that was
    // already serving has its `preview.ready` in the log already, and re-announcing remounts
    // the frame underneath whoever is using the app.
    const previewPort =
      acquired.value.repository === undefined
        ? core.previewPort
        : acquired.value.repository.previewPort;
    startPreviewAnnouncement(core, scope, {
      acquired: acquired.value,
      history: await scope.history.read(),
      port: previewPort,
      signal: options.signal,
    });

    await sink.drain();
    getLogger().info({ created: acquired.value.created }, "project resumed");

    // A project that has just come back up is serving again, and its card may be showing
    // nothing at all — every project made before there was a browser to photograph one has
    // no picture, and a turn is the only other thing that would take it. Only for a sandbox
    // this created: one that was already serving has not changed since whatever last
    // photographed it.
    //
    // Only asked for here, because the lease is held until the continuation below is done and
    // a browser launch must not be able to delay that, or the resume, or the next message.
    //
    // With the runtime's own preview deadline rather than the lane's shorter one: nothing above
    // waited for the dev server, so it may still be coming up, and a picture the announcement
    // would still have got is one this should get too.
    if (acquired.value.created && previewPort !== null)
      await photograph(core, session.projectId, acquired.value.id, previewPort, {
        previewTimeoutMs: core.previewTimeoutMs,
      });

    // Last of all, and after everything the caller asked for is done: continuing a job runs
    // turns, which take minutes, and the project is up and usable the whole time. The caller
    // does not wait on this — `POST /projects/:id/open` has already answered — but the queue
    // does, which is what stops a message sent during a continuation interleaving with it.
    await continueJob(core, scope, acquired.value.id, options, acquired.value.repository);

    return { ok: true, sandboxId: acquired.value.id, created: acquired.value.created };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    getLogger().error({ err: error }, "could not resume the project");
    return { ok: false, reason: "internal", message };
  } finally {
    // Nothing this call promised may be written after it returns: the lease goes with it.
    await sink.settle().catch(() => {});
  }
}

/**
 * Picking a job back up where a process restart left it.
 *
 * The log is where the state is kept, so this folds it and acts on what `continue-job.ts`
 * makes of the result — no supervisor, no scan, no jobs index. Three of its four answers cost
 * nothing: an unfinished job with no commit behind it is closed, a job already sitting at a
 * checkpoint is closed, and a session with nothing open does nothing at all.
 *
 * **The restored workspace's HEAD goes in alongside it.** A turn commits before it announces
 * the commit, so a log that stops in that gap describes a project that committed nothing while
 * the sandbox holds the commit. Reading HEAD here is what stops that work being closed out
 * unverified and left there.
 *
 * **A throw here never fails the resume, and never leaves the job open.** The project is up
 * either way, and reporting the open as broken because a continuation fell over would take the
 * app away from somebody over work they can restart with a sentence. Closing the job is the
 * other half: left open, it is one that every subsequent open would try to continue again.
 */
async function continueJob(
  core: RuntimeCore,
  scope: TurnScope,
  sandboxId: string,
  options: ContinueOptions,
  repository?: RepositorySource,
): Promise<void> {
  const { session, sink } = scope;
  const history = await scope.history.read();
  const state = foldJobs(history);

  // Asked before HEAD is read, because reading it is a round trip into the sandbox and most
  // opens have nothing open to continue. `continuationFor` answers `none` for these anyway —
  // this only decides whether the evidence is worth fetching.
  if (unclosedJob(state) === undefined) return;

  const continuation = continuationFor(state, {
    workspaceHeadSha: await workspaceHead(core, sandboxId),
  });

  if (continuation.kind === "none") return;
  // Checked after the HEAD read, as a message checks it, because that read can be slow and does
  // not itself listen for the abort: a resume that lost its lease meanwhile must not write a
  // close or settle the repository job behind whoever holds the session now.
  // Read through a local so the narrowing stays here: the catch below asks again, later.
  const { signal } = options;
  if (signal?.aborted === true) return;

  if (continuation.kind === "close") {
    await closeLeftOpen(core, scope, sandboxId, continuation, options);
    getLogger().info(
      { jobId: continuation.jobId, outcome: continuation.outcome },
      "an open job had nothing left to do and was closed",
    );
    return;
  }

  // The resume owns this continuation's lease, but each repair gets a separate turn id.
  const { turnId: _resumeTurnId, ...inherited } = options;

  const run: JobRun = {
    requestId: options.turnId,
    settings: {
      sessionId: session.sessionId,
      ...inherited,
      ...(repository === undefined ? {} : { workspace: "repository" }),
    },
    session,
    sink,
    sandboxId,
    jobId: continuation.jobId,
    objective: continuation.objective,
    plan: approvedPlanOfJob(history, continuation.jobId),
    attempts: [...continuation.attempts],
    // Where the budget stopped, not where it starts. Resetting it is how a project that
    // restarts under a check it cannot pass repairs forever.
    repairs: continuation.attemptsUsed,
    turn: scope,
    open: true,
    previewPort: repository === undefined ? core.previewPort : repository.previewPort,
  };

  getLogger().info(
    { jobId: run.jobId, kind: continuation.kind, repairs: run.repairs },
    "continuing an open job",
  );

  // The commit the job left behind, arbitrated as the claim its turn would have made. Nothing
  // is preserved or photographed off it: it reached storage before the process died, which is
  // how it is here to be checked at all.
  const outcome: TurnOutcome = {
    ok: true,
    turnId: scope.turnId,
    commitSha: continuation.kind === "verify" ? continuation.commitSha : null,
  };

  try {
    await prepareRepositoryJob(core, run);
    await driveJob(core, run, {
      outcome,
      failed: continuation.kind === "repair" ? continuation.failed : null,
      announce: continuation.kind === "verify" ? continuation.announce : true,
      fresh: false,
    });
  } catch (error) {
    getLogger().error({ err: error, jobId: run.jobId }, "could not continue the open job");

    // A resume itself has no turn, but a durable repair prompt does. Context preparation
    // can throw before the agent emits a start or terminal for that child. Drained first,
    // best effort: an ending the sink is holding for the preview is not yet `terminal`, and
    // reading it early would close the same turn twice.
    await sink.drain().catch(() => {});
    if (run.turn !== scope && sink.terminal === null) {
      run.turn.emit("turn.failed", {
        reason: options.signal?.aborted === true ? "cancelled" : "internal",
        message: error instanceof Error ? error.message : String(error),
      });
    }

    // The same reasoning the turn path's catch uses, for the same reason: a job left open by a
    // continuation that fell over is one that the *next* open would try to continue too, and
    // nothing about the failure has changed by then.
    if (run.open) {
      run.turn.emit("job.completed", { jobId: run.jobId, outcome: "abandoned" });
      await sink.drain().catch(() => {});
      await finishRepositoryJob(core, {
        scope: run.turn,
        sandboxId,
        jobId: run.jobId,
        requestId: run.requestId,
        signal: options.signal,
      });
    }
  }
}

/**
 * Closing a job a dead worker left open, without continuing it, and settling its repository job,
 * which would otherwise wait on a publish that is never coming.
 *
 * The caller's turn writes the closing event: a resume's, or the message's that superseded it.
 */
async function closeLeftOpen(
  core: RuntimeCore,
  scope: TurnScope,
  sandboxId: string,
  closing: { jobId: string; outcome: JobOutcome },
  options: { turnId: string; signal?: AbortSignal | undefined },
  /** What the person is told about it, right after it closes. */
  notice?: string,
): Promise<void> {
  // Rebuilt rather than passed on: a continuation is a `closing` with a `kind` beside it, and
  // payloads are strict, so a row carrying that key fails to parse on every later read.
  scope.emit("job.completed", { jobId: closing.jobId, outcome: closing.outcome });
  if (notice !== undefined) scope.emit("system.notice", { level: "info", text: notice });
  await scope.sink.drain();
  await finishRepositoryJob(core, {
    scope,
    sandboxId,
    jobId: closing.jobId,
    requestId: options.turnId,
    signal: options.signal,
  });
}

/**
 * A message is about to open a job: close whatever job a dead worker left open first.
 *
 * Only `resumeSession` continues an open job, and `unclosedJob` reads only the newest, so a job still
 * open when the message's `job.started` is written would never be continued or closed. Under the
 * message's lease nothing else can be writing to the session, so an open job here is one whose
 * worker died. The log's own answer is kept where it has one; otherwise the message supersedes
 * the job rather than spending checks and repair turns on an objective the person has moved on
 * from, and the notice says what became of it (`closingForNewJob`). A job verified and
 * checkpointed whose worker died before `job.completed` is closed here too (`unclosedJob`): its
 * repository job is still waiting to be settled, and after this message nothing would settle it.
 */
export async function closeInterrupted(
  core: RuntimeCore,
  scope: TurnScope,
  sandboxId: string,
  history: readonly StoredEvent[],
  request: { turnId: string; signal?: AbortSignal | undefined },
): Promise<void> {
  const state = foldJobs(history);
  const job = unclosedJob(state);
  // Asked before HEAD is read, for the reason `continueJob` asks first: most turns have nothing open.
  if (job === undefined) return;

  const closing = closingForNewJob(state, {
    workspaceHeadSha: await workspaceHead(core, sandboxId),
  });
  if (closing === null) return;
  // A message stopped before it ran must not take the job away from Resume: superseding is only
  // honest when new work actually replaces it. Checked after the HEAD read, which can be slow
  // and does not itself listen for the abort.
  request.signal?.throwIfAborted();

  const notice = closing.outcome === "superseded" ? supersededNotice(job.objective) : undefined;
  await closeLeftOpen(core, scope, sandboxId, closing, request, notice);
  getLogger().info(closing, "a message closed the job a dead worker left open");
}

/**
 * What the restored project is actually sitting on, for the continuation to weigh against
 * what its log remembers.
 *
 * Read here rather than inside `continue-job.ts` so that decision stays a pure function of its
 * inputs. A failure is not one: a repository with no commits and a sandbox that will not answer
 * both mean "nothing to say", and the log is then the whole of the evidence.
 */
async function workspaceHead(core: RuntimeCore, sandboxId: string): Promise<string | null> {
  const head = await currentSha(core.options.sandbox, sandboxId);
  // An empty answer is no answer. `currentSha` trims, and a blank sha passed on as evidence
  // would beat the log's own `headSha` with nothing at all.
  if (head.ok) return head.value === "" ? null : head.value;

  getLogger().warn(
    { reason: head.error.code },
    "could not read the workspace HEAD; continuing on the log alone",
  );
  return null;
}
