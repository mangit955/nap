/**
 * A person's message, from its `user.message` to the job it opens: `/compact`, a plan proposal,
 * an approval, a Fix it, or an ordinary prompt, and the steering left over once its job is done.
 * Part of `SingleAgentRuntime`; the rules every turn keeps are in `single-agent-runtime.ts`.
 */
import { failedAppTestGoal } from "@nap/shared/app-testing";
import type { NapEvent } from "@nap/shared/events";
import { getLogger } from "@nap/shared/logging";
import { pendingPlan } from "@nap/shared/plan-mode";
import type { TurnOutcome, TurnRequest } from "@nap/shared/ports/runtime";
import { TurnAbortError } from "@nap/shared/turn-abort";
import { driveJob } from "./job-loop.ts";
import {
  acquire,
  finishRepositoryJob,
  prepareRepositoryJob,
  startPreviewAnnouncement,
} from "./project-steps.ts";
import { closeInterrupted } from "./resume-session.ts";
import {
  type JobRun,
  openScope,
  type Payload,
  type RuntimeCore,
  type TurnScope,
} from "./runtime-core.ts";
import { runAttempt } from "./turn-attempt.ts";

/**
 * Why an approval built nothing: the plan it names had already been approved, revised or set
 * aside by the time its turn ran. Said plainly, because the person approved something and is owed
 * a reason nothing happened.
 */
const STALE_APPROVAL =
  "That plan was no longer waiting for approval, so nothing was built. Approve the latest plan, or say what to build.";

/** Why a Fix it changed nothing: the test it names is not one with a failure in this session. */
const UNKNOWN_FAILED_TEST =
  "There is no failed app test here to fix, so nothing was changed. Test the app again, then fix what it finds.";

export async function runTurnLogged(
  core: RuntimeCore,
  request: Extract<TurnRequest, { message: string }>,
  turnId: string,
): Promise<TurnOutcome> {
  const scope = await openScope(core, request.sessionId, turnId);

  if (scope === null) {
    getLogger().warn("turn refused: no such session");
    return {
      ok: false,
      turnId,
      reason: "internal",
      message: `unknown session ${request.sessionId}`,
    };
  }

  const outcome = await runTurnInScope(core, request, turnId, scope);
  await closeSteering(request, scope);
  return outcome;
}

/**
 * Ends steering for a request whose last turn is over (ADR-0028).
 *
 * After the job loop rather than after the person's turn, so a repair can still read what was
 * sent while the checks ran. Whatever nothing read becomes the next turn — unless the request was
 * stopped, in which case nothing more runs and each unread steer is handed back with an event
 * saying so. The queue decides that as well as this: a Stop already on the request's row drops
 * them even when the abort has not reached this process yet. A worker that has lost its lease
 * resolves nothing here, and the janitor answers for those steers once it reclaims the request.
 *
 * The reason names who ended it. Only a person's Stop is `stopped`; a drain that ran out of time
 * or a lease that went away is `interrupted`, as a dead worker is, because the pane tells the
 * person which of the two happened to their message.
 *
 * The dropped events are under the request's own turn id, as the received ones are, and after
 * that turn's terminal event. They open nothing: no reader of the log treats a steer as the start
 * of a turn.
 */
async function closeSteering(
  request: Extract<TurnRequest, { message: string }>,
  scope: TurnScope,
): Promise<void> {
  if (request.steering === undefined) return;
  try {
    const closed = await request.steering.close(
      request.signal?.aborted === true ? "drop" : "defer",
    );
    const reason =
      request.signal?.reason instanceof TurnAbortError && request.signal.reason.code !== "cancelled"
        ? "interrupted"
        : "stopped";
    for (const steer of closed.dropped)
      scope.emit("steer.dropped", { steerId: steer.id, text: steer.text, reason });
    if (closed.dropped.length > 0) await scope.sink.drain();
    if (closed.deferred.length > 0 || closed.dropped.length > 0)
      getLogger().info(
        { deferred: closed.deferred.length, dropped: closed.dropped.length },
        "steers the request never read were resolved",
      );
  } catch (error) {
    // The request still settles, and its turn's outcome stands. Steers left waiting on a settled
    // request are read by nothing; the pane offers each back once the session is idle.
    getLogger().warn({ err: error }, "could not close steering for a request");
  }
}

async function runTurnInScope(
  core: RuntimeCore,
  request: Extract<TurnRequest, { message: string }>,
  turnId: string,
  scope: TurnScope,
): Promise<TurnOutcome> {
  const { session, sink } = scope;

  /**
   * The job, once one is open — held here so the catch below can write under the turn that is
   * actually running and close a job that a throw left open. Both move on with each repair,
   * and a throw can land between one turn ending and the next beginning.
   */
  let run: JobRun | null = null;
  const manualCompactionId =
    request.message.trim() === "/compact" ? crypto.randomUUID() : undefined;
  let pendingCompaction = manualCompactionId;

  const emit = <T extends NapEvent["type"]>(type: T, payload: Payload<T>): void => {
    (run?.turn ?? scope).emit(type, payload);
  };

  getLogger().info({ chars: request.message.length }, "turn started");

  try {
    if (pendingCompaction !== undefined) {
      emit("compaction.started", { id: pendingCompaction, trigger: "manual" });
      await sink.drain();
    }
    // Read before the message is logged: the context engine appends the turn's own message
    // itself, so finding it in the history too would send it to the model twice.
    const history = await scope.history.read();

    if (manualCompactionId !== undefined) {
      request.signal?.throwIfAborted();
      if (request.attachments?.length) throw new Error("Send /compact without attachments.");
      if (!history.some((event) => event.type === "agent.message" || event.type === "tool.result"))
        throw new Error("There is no complete conversation to compact yet.");
      const acquired = await acquire(core, session);
      if (!acquired.ok) throw new Error(acquired.error.message);
      const previewPort =
        acquired.value.repository === undefined
          ? core.previewPort
          : acquired.value.repository.previewPort;
      for (const notice of acquired.value.notices) emit("system.notice", notice);
      startPreviewAnnouncement(core, scope, {
        acquired: acquired.value,
        history,
        port: previewPort,
        signal: request.signal,
      });
      request.signal?.throwIfAborted();
      const outcome = await runAttempt(core, {
        settings: request,
        scope,
        sandboxId: acquired.value.id,
        previewPort,
        prompt: "",
        promptSource: "user",
        commitSubject: "",
        history,
        manualCompaction: {
          id: manualCompactionId,
          onSettled: () => {
            pendingCompaction = undefined;
          },
        },
      });
      if (!outcome.ok && pendingCompaction !== undefined) {
        emit("compaction.failed", {
          id: pendingCompaction,
          message: outcome.message,
          cancelled: outcome.reason === "cancelled",
          usage: null,
        });
        await sink.drain();
      }
      return outcome;
    }

    // **Before the sandbox, and durable before it.** Acquiring a workspace takes seconds on a
    // project's first turn, and this used to sit after it: nothing whatsoever reached the client
    // until the sandbox existed, so somebody who had just described their app watched an empty
    // pane for the whole of a cold start. Their own words come back first instead, and the same
    // event is what turns the preview pane to *starting* (`apps/web/src/preview/preview-state.ts`),
    // so the wait is something the UI can draw rather than a gap.
    //
    // Drained rather than left on the chain, because everything below is slow and a crash in it
    // would otherwise lose the one thing the person can see. Nothing is retracted if the sandbox
    // then cannot be had: the message is the record of what was asked, and a refusal that erased
    // it would leave a failure with no question above it. No job is opened and nothing is
    // committed on that path, exactly as before.
    emit("user.message", {
      text: request.message,
      ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
      ...(request.plan === undefined ? {} : { plan: request.plan }),
      ...(request.fixesTest === undefined ? {} : { fixesTest: request.fixesTest }),
    });
    await sink.drain();

    // An approval names a plan, and the plan must still be the one waiting. Admission checked
    // this already; it is checked again here because only under the lease does the log stop
    // moving — two tabs approving the same plan both pass admission, and only one may build it.
    // Read from the history taken before this prompt was logged, which is what it answers.
    const approved =
      request.plan?.intent === "approve"
        ? pendingPlan(history, request.plan.planTurnId)
        : undefined;
    if (request.plan?.intent === "approve" && approved === undefined) {
      emit("turn.failed", { reason: "internal", message: STALE_APPROVAL });
      await sink.drain();
      return { ok: false, turnId, reason: "internal", message: STALE_APPROVAL };
    }

    // A Fix it is for the goal the failed test was judged against, looked up here rather than
    // taken from the prompt, whose words a client wrote. Without this the job's objective — the
    // repair instructions — would become the next test's goal, nesting deeper on each repair.
    const goal =
      request.fixesTest === undefined ? undefined : failedAppTestGoal(history, request.fixesTest);
    if (request.fixesTest !== undefined && goal === undefined) {
      emit("turn.failed", { reason: "internal", message: UNKNOWN_FAILED_TEST });
      await sink.drain();
      return { ok: false, turnId, reason: "internal", message: UNKNOWN_FAILED_TEST };
    }

    const sandboxId = await acquire(core, session, request.signal);
    if (!sandboxId.ok) {
      // A cancelled acquire reports itself as `unavailable`, the one code it has. Whoever is told
      // that was asked to stop rather than let down, so it ends the way any other abort does.
      request.signal?.throwIfAborted();
      emit("turn.failed", { reason: "sandbox_unavailable", message: sandboxId.error.message });
      await sink.drain();
      return {
        ok: false,
        turnId,
        reason: "sandbox_unavailable",
        message: sandboxId.error.message,
      };
    }

    // A plan mode turn opens no job, as a compaction does not: it is not meant to change
    // anything, so there is no commit to arbitrate, nothing to snapshot or photograph, and
    // nothing an open could find unfinished and continue (ADR-0025). The approval opens the job.
    if (request.plan?.intent === "propose") {
      for (const notice of sandboxId.value.notices) emit("system.notice", notice);
      const repository = sandboxId.value.repository;
      const previewPort = repository === undefined ? core.previewPort : repository.previewPort;
      startPreviewAnnouncement(core, scope, {
        acquired: sandboxId.value,
        history,
        port: previewPort,
        signal: request.signal,
      });
      return await runAttempt(core, {
        settings: {
          ...request,
          ...(repository === undefined ? {} : { workspace: "repository" }),
        },
        scope,
        sandboxId: sandboxId.value.id,
        previewPort,
        prompt: request.message,
        attachments: request.attachments,
        promptSource: "user",
        commitSubject: request.message,
        history,
        mode: "plan",
      });
    }

    await closeInterrupted(core, scope, sandboxId.value.id, history, request);
    // Settling the job it closed can mean publishing a pull request, which takes long enough for
    // the message to be stopped or its lease to go. Either way the job it was about to open is
    // no longer its to open.
    request.signal?.throwIfAborted();

    // A job opens on a prompt, and this turn belongs to it. Opened after the sandbox is in
    // hand because a job that could never run is a job nothing will ever close — and the
    // objective repeats the message on purpose, so the log answers "what was asked" without
    // a reader having to work out which message belongs to which job.
    const jobId = crypto.randomUUID();
    // A job carrying out a plan is for what the plan is for: "Approved" says nothing about it.
    const objective = objectiveOf(approved === undefined ? request.message : approved.title);
    const plan =
      approved === undefined ? undefined : { title: approved.title, plan: approved.plan };
    emit("job.started", {
      jobId,
      objective,
      ...(goal === undefined || goal === objective ? {} : { goal }),
    });

    // Before the preview, which is about to show whatever state the notice is explaining.
    for (const notice of sandboxId.value.notices) emit("system.notice", notice);

    // Only for a sandbox the log has not announced (`preview-announced.ts`): one this turn
    // created, or one whose creating turn ended before its dev server answered. A resumed one
    // that was announced is already serving — the client replays that, and re-announcing would
    // reload the app underneath someone in the middle of using it, on every turn.
    //
    // Started, not awaited: the agent has no use for the preview, and a dev server reinstalling
    // dependencies after a restore would otherwise stand between the person and the first
    // model call for up to the whole timeout.
    const repository = sandboxId.value.repository;
    const previewPort = repository === undefined ? core.previewPort : repository.previewPort;
    startPreviewAnnouncement(core, scope, {
      acquired: sandboxId.value,
      history,
      port: previewPort,
      signal: request.signal,
    });

    run = {
      requestId: request.turnId,
      settings: { ...request, ...(repository === undefined ? {} : { workspace: "repository" }) },
      session,
      sink,
      sandboxId: sandboxId.value.id,
      jobId,
      objective,
      plan,
      attempts: [],
      repairs: 0,
      turn: scope,
      open: true,
      previewPort,
    };

    await prepareRepositoryJob(core, run);

    const outcome = await runAttempt(core, {
      settings: run.settings,
      scope,
      sandboxId: run.sandboxId,
      previewPort: run.previewPort,
      prompt: request.message,
      attachments: request.attachments,
      promptSource: "user",
      commitSubject: approved === undefined ? request.message : approved.title,
      history,
      job: { objective, attempts: [], ...(plan === undefined ? {} : { plan }) },
    });

    return await driveJob(core, run, { outcome, failed: null, announce: true, fresh: true });
  } catch (error) {
    const cancelled = request.signal?.aborted === true;
    const message = cancelled
      ? "The turn was cancelled."
      : error instanceof Error
        ? error.message
        : String(error);
    if (pendingCompaction !== undefined)
      emit("compaction.failed", { id: pendingCompaction, message, cancelled, usage: null });

    // Only if the turn is not already closed — a thrown error after a `turn.failed` would
    // otherwise close the same turn twice. Drained first, best effort, because an ending the
    // sink is holding until the preview is announced has not reached `terminal` yet.
    await sink.drain().catch(() => {});
    if (sink.terminal === null)
      emit("turn.failed", { reason: cancelled ? "cancelled" : "internal", message });

    // The job goes with it, whether or not the turn that crashed had already ended: a job left
    // open is one the next opening of this project would continue, spending tokens on the
    // aftermath of a crash. Tracked rather than inferred from the turn, because the throw can
    // land between a turn ending and the next one starting.
    if (run?.open === true) emit("job.completed", { jobId: run.jobId, outcome: "abandoned" });

    // Best effort: if persistence is what broke, there is nowhere left to record it.
    await sink.drain().catch(() => {});
    if (run !== null) {
      await finishRepositoryJob(core, {
        scope: run.turn,
        sandboxId: run.sandboxId,
        jobId: run.jobId,
        requestId: run.requestId,
        signal: request.signal,
      });
    }

    return {
      ok: false,
      turnId: (run?.turn ?? scope).turnId,
      reason: cancelled ? "cancelled" : "internal",
      message,
    };
  } finally {
    // Nothing this call promised may be written after it returns: the lease goes with it.
    await sink.settle().catch(() => {});
  }
}

/**
 * What the job records as having been asked.
 *
 * The message, whole — a job's objective is the request rather than a summary of it, and the
 * repair prompt that reads it back needs the detail. The fallback is for a caller below the
 * HTTP route, which is the only way an empty message reaches here: the event contract requires
 * an objective, and refusing to open a job would be a turn nothing could ever close.
 */
function objectiveOf(message: string): string {
  const objective = message.trim();
  return objective === "" ? "an unstated objective" : objective;
}
