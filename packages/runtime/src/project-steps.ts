/**
 * What a turn does to its project outside the agent: get a sandbox, announce the preview, commit,
 * snapshot, photograph, and prepare and settle an imported repository's job. Part of
 * `SingleAgentRuntime`.
 */
import { commitAll } from "@nap/sandbox/git";
import type { DiffStat } from "@nap/shared/git-protocol";
import { getLogger } from "@nap/shared/logging";
import type { PendingEvent, StoredEvent } from "@nap/shared/ports/event-store";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import type { SessionRecord } from "@nap/shared/ports/session-store";
import type { Result } from "@nap/shared/result";
import { type AcquiredSandbox, acquireSandbox } from "./acquire-sandbox.ts";
import { shouldAnnouncePreview } from "./preview-announced.ts";
import type { JobRun, RuntimeCore, TurnScope } from "./runtime-core.ts";
import { captureSnapshot } from "./teardown.ts";

/** Git's own convention for a subject line, and what every log viewer is laid out for. */
const COMMIT_SUBJECT_LIMIT = 72;

/**
 * Puts the turn's work somewhere that outlives the sandbox.
 *
 * **A sandbox is the only copy of a project until this runs.** It used to run only when
 * someone closed the project or the reaper swept it — and the reaper lives in this process,
 * so anything that stopped the process left the provider's own timer to delete the work.
 * That is the window every deploy sits in. Snapshotting here closes it: the cost is one
 * bundle and one upload per turn, against losing everything since the last time a project
 * happened to go idle.
 *
 * Deliberately after the turn's terminal event is persisted and published, so nothing the
 * user is waiting on is held up by it — the caller answers the request long before this and
 * runs the turn detached.
 *
 * **Only for a turn that committed.** `null` means the turn changed no files, and a git
 * bundle holds commits rather than a working tree, so there would be nothing new in it.
 *
 * **A failure here never fails the turn.** The turn happened, and its work is still in the
 * live sandbox with the reaper as a backstop; discarding a completed turn to report a backup
 * problem would be the worse trade. It is not told to the user either — there is no action
 * for them to take, and a warning nobody can act on is what teaches people to ignore the
 * warnings that matter.
 *
 * **It finishes before the lease goes back, which is the one thing here a person pays for and
 * the reason it is not beside the photograph.** The next turn may start on any worker, and the
 * only thing that orders two snapshots of one project, or a snapshot against the restore a
 * lost sandbox triggers, is that they never overlap. See `docs/scaling-design.md` §17 (B-7).
 *
 * **Inside a job it holds up the next round.** A repair begins only once the round before has
 * settled here, so a worker that dies outright mid-repair leaves at most the repair's own work
 * outside storage. Letting the two overlap would need a durable record of a pending snapshot
 * that the reaper reconciles, which is a follow-up rather than something a `finally` can stand
 * in for. Never rejects, which the waits on it rely on: a failed upload must not fail the job.
 */
export async function preserve(
  core: RuntimeCore,
  projectId: string,
  sandboxId: string,
  commitSha: string | null,
): Promise<void> {
  if (core.restore === null || commitSha === null) return;

  const captured = await captureSnapshot({
    sandbox: core.options.sandbox,
    objects: core.restore.objects,
    snapshots: core.restore.snapshots,
    projectId,
    sandboxId,
  }).catch((error: unknown) => ({ ok: false as const, error: { message: String(error) } }));

  if (captured.ok) {
    getLogger().info({ key: captured.value.key, commitSha }, "turn snapshotted");
    return;
  }

  getLogger().warn(
    { commitSha, reason: captured.error.message },
    "could not snapshot the turn; the work is still only in the sandbox",
  );
}

/**
 * Asks for a picture of the project while it is still up, for the dashboard's card.
 *
 * **A picture can only be taken while a sandbox lives**, and the card is looked at days
 * later, when nothing is running to point a browser at. So every moment the project is
 * known to be serving is a chance worth taking: the end of a turn that changed something,
 * and a project coming back up.
 *
 * Whoever calls decides *whether* there is anything new to see — a turn that committed
 * nothing, or a sandbox that was already serving, has not changed since the last shot. What
 * happens after that is the lane's, and none of it is under the lease.
 */
export async function photograph(
  core: RuntimeCore,
  projectId: string,
  sandboxId: string,
  previewPort = core.previewPort,
  wait: { previewTimeoutMs?: number } = {},
): Promise<void> {
  await core.options.thumbnails?.request({ projectId, sandboxId, port: previewPort, ...wait });
}

/**
 * Tells the client where the project is served, once something actually answers there —
 * without making the turn wait for it.
 *
 * `waitForPreview` rather than `getPreviewUrl`: the second only composes an address, and a
 * preview shown before the dev server and its public proxy are both up is an error page.
 *
 * **Only when it is owed**, which `shouldAnnouncePreview` decides from whether this call
 * created the sandbox and what the log already says. Every entry point asks here, so none of
 * them can disagree about it.
 *
 * **Started, never awaited, and the sink is what makes that safe.** The event is handed to
 * `EventSink.eventually`, which writes it the moment the dev server answers, under the turn
 * that asked, wherever the stream has got to. The sink holds any turn or job ending emitted
 * meanwhile until it is known, so the rule a reader can rely on is: **a `preview.ready`
 * precedes the first ending emitted after it was started** — the turn's own on a turn, and on
 * a resume whichever the continuation it runs writes first. The two points this is settled at
 * are before verification, which probes the preview itself, and every entry point's exit,
 * because a write after the runtime returns is a write without a lease.
 *
 * **How long it waits is decided here too.** A sandbox this call created gets the full
 * `previewTimeoutMs`: it is expected to come up, a restore may be reinstalling dependencies, and
 * only its creating call is paying. One found running gets `previewRecheckMs`, since it is asked
 * about on every call and whatever ending is emitted meanwhile is held for the answer — except
 * before an app test's recording, which waits the full time either way: nothing short is held
 * up, and filming a server still coming up would record the wrong thing.
 *
 * A timeout is not a turn failure. A slow dev server is no reason to refuse to edit the
 * project — the pane keeps showing that it is starting, and the agent gets on with the work. A
 * cancelled turn stops waiting at once: the port takes no signal, so the wait is raced against
 * it, and the dev-server probe left running behind it writes nothing. Neither loses the
 * announcement for good: the log then holds none, so the next call that finds the sandbox
 * running starts it again.
 */
export function startPreviewAnnouncement(
  core: RuntimeCore,
  scope: TurnScope,
  options: {
    acquired: AcquiredSandbox;
    history: readonly StoredEvent[];
    port: number | null;
    signal: AbortSignal | undefined;
    /** Before an app test films the app, which takes the full wait. */
    recording?: true;
  },
): void {
  const { acquired, history, port, signal } = options;
  if (port === null || !shouldAnnouncePreview({ created: acquired.created, history })) return;
  // Not even started: a probe nobody will read is a polling loop running to its deadline.
  if (signal?.aborted) return;
  const { session, turnId, sink } = scope;
  const answered = unlessAborted(
    core.options.sandbox.waitForPreview(acquired.id, port, {
      timeoutMs:
        acquired.created || options.recording === true
          ? core.previewTimeoutMs
          : core.previewRecheckMs,
    }),
    signal,
  );
  sink.eventually(
    answered.then((ready): PendingEvent | null =>
      ready?.ok === true
        ? {
            type: "preview.ready",
            payload: { url: ready.value, port },
            sessionId: session.sessionId,
            turnId,
            createdAt: core.now(),
          }
        : null,
    ),
  );
}

/** See `acquire-sandbox.ts`, which owns the four paths and their ordering. */
export async function acquire(
  core: RuntimeCore,
  session: SessionRecord,
  signal?: AbortSignal,
): Promise<Result<AcquiredSandbox, SandboxError>> {
  return await acquireSandbox(
    {
      sandbox: core.options.sandbox,
      sessions: core.options.sessions,
      restore: core.restore,
      ttlMs: core.sandboxTtlMs,
      signal,
      ...(core.options.repository === undefined ? {} : { repository: core.options.repository }),
      ...(core.options.capacity === undefined ? {} : { capacity: core.options.capacity }),
    },
    session,
  );
}

export async function prepareRepositoryJob(core: RuntimeCore, run: JobRun): Promise<void> {
  if (core.options.repository === undefined) return;
  if (run.settings.signal?.aborted) throw new Error("The repository job was cancelled.");
  const prepared = await core.options.repository.prepareJob({
    session: run.session,
    sandboxId: run.sandboxId,
    jobId: run.jobId,
    requestId: run.requestId,
    signal: run.settings.signal,
  });
  if (!prepared.ok) throw new Error(prepared.error.message);
  if (run.settings.signal?.aborted) throw new Error("The repository job was cancelled.");
}

export async function finishRepositoryJob(
  core: RuntimeCore,
  options: {
    scope: TurnScope;
    sandboxId: string;
    jobId: string;
    requestId: string;
    signal?: AbortSignal | undefined;
  },
): Promise<void> {
  if (core.options.repository === undefined || options.scope.sandboxStopped) return;
  const { scope, sandboxId, jobId, requestId, signal } = options;
  try {
    const history = await scope.history.read();
    const completed = history.findLast(
      (event) => event.type === "job.completed" && event.payload.jobId === jobId,
    );
    if (completed?.type !== "job.completed") return;
    const finished = await core.options.repository.finishJob({
      session: scope.session,
      sandboxId,
      jobId,
      requestId,
      signal,
      outcome: completed.payload.outcome,
    });
    if (!finished.ok) {
      scope.emit("system.notice", { level: "warning", text: finished.error.message });
      await scope.sink.drain();
    }
  } catch {
    scope.emit("system.notice", {
      level: "warning",
      text: "The job finished, but its GitHub update failed. You can retry publishing from this project.",
    });
    await scope.sink.drain().catch(() => {});
  }
}

/**
 * Commits whatever the turn changed, for the agent to report in `turn.completed`.
 *
 * Throws when the commit fails, rather than returning "no commit". The two are not the
 * same thing: `null` means the turn changed nothing, and reporting a successful turn that
 * silently lost its changes is the worse of the two lies.
 */
export async function commit(
  core: RuntimeCore,
  sandboxId: string,
  message: string,
): Promise<{ commitSha: string | null; diff: DiffStat | null }> {
  const committed = await commitAll(core.options.sandbox, sandboxId, commitMessage(message));
  if (!committed.ok) {
    throw new Error(`could not commit the turn's changes: ${committed.error.message}`);
  }
  return { commitSha: committed.value.sha, diff: committed.value.diff };
}

/** `work`, or `null` the moment `signal` aborts — for a wait the port gives no way to cancel. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | null> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    // Abandoned unread, so a rejection would otherwise be unhandled.
    work.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const abandon = () => resolve(null);
    signal.addEventListener("abort", abandon, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abandon);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abandon);
        reject(error);
      },
    );
  });
}

/**
 * The commit subject for a turn: what the user asked for, on one line.
 *
 * A project's git history is the record of the conversation that produced it, so the request
 * is a better subject than anything generated. Long messages are truncated instead of being
 * wrapped into the body, because a subject line is what every log viewer shows.
 */
export function commitMessage(message: string): string {
  const [firstLine = ""] = message.trim().split("\n");
  const subject = firstLine.trim();

  if (subject === "") return "Nap turn";
  if (subject.length <= COMMIT_SUBJECT_LIMIT) return subject;

  return `${subject.slice(0, COMMIT_SUBJECT_LIMIT - 1)}…`;
}
