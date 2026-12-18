/**
 * One turn of a job: build its context, run the agent, and report how it ended. A user's turn
 * and a repair are the same turn with a different prompt, which is why both come through here.
 * Part of `SingleAgentRuntime`.
 */

import type { PromptSource } from "@nap/shared/events";
import { getLogger } from "@nap/shared/logging";
import { modelSupportsImages } from "@nap/shared/model-capabilities";
import type { AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { JobContext } from "@nap/shared/ports/context-engine";
import type { StoredEvent } from "@nap/shared/ports/event-store";
import type { TurnOutcome, TurnRequest } from "@nap/shared/ports/runtime";
import type { RequestSteering, Steer } from "@nap/shared/ports/steer-queue";
import type { AppTestRecordingClock } from "./app-test-recording.ts";
import type { AppTestRun } from "./app-test-run.ts";
import { COMPACTION_FALLBACK_BUDGET_TOKENS, contextCompactor } from "./compaction.ts";
import { compactionHistoryFile } from "./compaction-history.ts";
import { commit } from "./project-steps.ts";
import { repairCommitSubject, repairPrompt } from "./repair-prompt.ts";
import type { RuntimeCore, TurnScope, TurnSettings } from "./runtime-core.ts";
import type { CheckFailure } from "./verify-turn.ts";

/**
 * One turn of a job: build its context, run the agent, and say how it ended.
 *
 * Everything that differs between the user's turn and a repair is a parameter here — the
 * prompt, where it came from, what its commit is called — and nothing else does. That is the
 * whole of ADR-0006's "a repair is a Turn": budgets, cancellation, event ordering, streaming
 * and commit-on-completion are not re-implemented for repairs because they are not reached
 * twice.
 *
 * Reports rather than throws, including when the agent ends a turn without ending it. The
 * caller decides what a failure means for the job.
 */
export async function runAttempt(
  core: RuntimeCore,
  options: {
    settings: TurnSettings;
    scope: TurnScope;
    sandboxId: string;
    /** What the model is being asked, which the context engine appends itself. */
    prompt: string;
    promptSource: PromptSource;
    attachments?: TurnRequest["attachments"];
    /** The subject for whatever this turn commits. */
    commitSubject: string;
    /** The session's events, read *before* this turn's prompt was logged. */
    history: StoredEvent[];
    /**
     * What the job is for and what its checks have said, for the prompt.
     *
     * Handed to the context engine rather than folded there: the component that owns the token
     * budget performs no I/O and does not read the log twice.
     */
    job?: JobContext;
    manualCompaction?: { id: string; onSettled: () => void };
    appTest?: { run: AppTestRun; clock?: AppTestRecordingClock };
    previewPort: number | null;
    /** A plan mode turn: read-only, ending on a proposal, and never committed (ADR-0025). */
    mode?: "plan";
  },
): Promise<TurnOutcome> {
  const { settings, scope, sandboxId, prompt, promptSource, commitSubject, history, job } = options;
  const { sink, emit, turnId } = scope;
  const appTest = options.appTest;

  // Preparation belongs to this turn too, even if it fails before the agent starts.
  sink.beginTurn();
  const compactionHistory = compactionHistoryFile({
    sandbox: core.options.sandbox,
    sandboxId,
    sessionId: settings.sessionId,
  });
  // A replaced or restored sandbox comes back without the file a summary cites, so every
  // compacted session confirms it before the agent is told it is there.
  const historyFile = await compactionHistory.sync(history);
  const context = await core.options.context.build({
    sessionId: settings.sessionId,
    sandboxId,
    userMessage: prompt,
    model: settings.model,
    attachments: options.attachments,
    history,
    historyFile,
    ...(job === undefined ? {} : { job }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.manualCompaction === undefined ? {} : { continuation: true }),
    sandbox: core.options.sandbox,
    memory: core.options.memory,
    ...(settings.workspace === undefined ? {} : { workspace: settings.workspace }),
  });

  settings.signal?.throwIfAborted();

  const computerAttempt = core.options.computer?.coordinator.forTurn({
    projectId: scope.session.projectId,
    sandboxId,
    lease: settings.lease,
  });
  // A fresh machine's desktop takes seconds to come up. Begun now, beside the model's first
  // step, it is usually up by the time the agent first looks, and that look waits for this
  // same start rather than beginning another (ProjectComputer shares it).
  if (
    core.options.computer !== undefined &&
    options.previewPort !== null &&
    options.manualCompaction === undefined &&
    options.mode !== "plan" &&
    modelSupportsImages(settings.model)
  )
    void core.options.computer.coordinator.desktop.start({
      sandboxId,
      devServerUrl: `http://localhost:${options.previewPort}`,
    });
  settings.work ??= { stopped: false };
  const work = settings.work;
  try {
    await core.options.agent.runTurn({
      sessionId: settings.sessionId,
      turnId,
      sandboxId,
      context,
      sandbox: core.options.sandbox,
      ...(core.options.computer === undefined ||
      computerAttempt === undefined ||
      options.previewPort === null
        ? {}
        : {
            computer: {
              desktop: computerAttempt.desktop,
              stopped: () => computerAttempt?.stopped() ?? true,
              objects: core.options.computer.objects,
              projectId: scope.session.projectId,
              devServerUrl: `http://localhost:${options.previewPort}`,
              beforeStore: () => sink.drain(),
              ...(appTest
                ? {
                    annotate: async (annotation) => appTest.run.annotate(annotation, appTest.clock),
                    beforeAction: (action) => appTest.run.beforeAction(action),
                    afterAction: (action, succeeded) => appTest.run.afterAction(action, succeeded),
                    screenshotStored: (toolCallId) => appTest.run.screenshotStored(toolCallId),
                    delivered: (toolCallIds) => appTest.run.delivered(toolCallIds),
                  }
                : {}),
            },
          }),
      onEvent: (event) => {
        sink.emit(event);
      },
      ...(settings.steering === undefined ||
      options.manualCompaction !== undefined ||
      appTest !== undefined
        ? {}
        : { steering: steeringFor(settings.steering, scope) }),
      ...(options.manualCompaction === undefined ? {} : { operation: "compact" }),
      compactContext: contextCompactor({
        ...(options.manualCompaction === undefined
          ? {}
          : { startedId: options.manualCompaction.id }),
        budgetTokens: context.budgetTokens ?? COMPACTION_FALLBACK_BUDGET_TOKENS,
        history: compactionHistory,
        read: async () => {
          await sink.drain();
          return scope.history.read();
        },
        emit: (event) => {
          switch (event.type) {
            case "compaction.started":
              emit(event.type, event.payload);
              break;
            case "compaction.completed":
              options.manualCompaction?.onSettled();
              emit(event.type, event.payload);
              break;
            case "compaction.failed":
              options.manualCompaction?.onSettled();
              emit(event.type, event.payload);
              break;
          }
        },
        drain: () => sink.drain(),
        rebuild: (history, historyFile) =>
          core.options.context.build({
            sessionId: settings.sessionId,
            sandboxId,
            userMessage: prompt,
            model: settings.model,
            // A generated test prompt is not in durable user history. Reintroduce it as
            // the current request after compaction, without protecting it in later turns.
            continuation: appTest === undefined,
            history,
            historyFile,
            ...(job === undefined ? {} : { job }),
            ...(options.mode === undefined ? {} : { mode: options.mode }),
            sandbox: core.options.sandbox,
            memory: core.options.memory,
          }),
      }),
      promptSource,
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      // Nothing to commit after a plan mode turn: it may not change anything, and the agent
      // skips the commit of a turn that ended on a proposal besides. Both, because a turn that
      // stopped without proposing must not commit either.
      ...(options.manualCompaction !== undefined ||
      options.appTest !== undefined ||
      options.mode === "plan"
        ? {}
        : {
            finalize: async () => {
              if (computerAttempt?.stopped())
                throw new Error("Computer input recovery is pending.");
              return commit(core, sandboxId, commitSubject);
            },
          }),
      ...(settings.signal === undefined ? {} : { signal: settings.signal }),
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
      // Passed straight through and read nowhere here: the runtime decides *when* a turn
      // runs, never who pays for it.
      ...(settings.credentials === undefined ? {} : { credentials: settings.credentials }),
    });
  } finally {
    if (computerAttempt) {
      const closed = await computerAttempt.close();
      if (!closed.ok || computerAttempt.stopped()) {
        work.stopped = true;
        scope.sandboxStopped = true;
        if (!closed.ok)
          emit("system.notice", {
            level: "warning",
            text: "Computer input recovery is pending. New work is blocked until input has drained.",
          });
      }
    }
  }

  await sink.drain();

  const terminal = sink.terminal;
  if (terminal?.type === "turn.completed") {
    return { ok: true, turnId, commitSha: terminal.payload.commitSha };
  }
  if (terminal?.type === "turn.failed") {
    return { ok: false, turnId, ...terminal.payload };
  }

  // The agent is supposed to end a turn exactly once. If it did not, the log would show
  // a turn that never closed, and anything replaying it would wait forever.
  const message = "the agent ended the turn without reporting an outcome";
  emit("turn.failed", { reason: "internal", message });
  await sink.drain();
  return { ok: false, turnId, reason: "internal", message };
}

/**
 * What the agent reads steers through: the request's waiting ones, each recorded where it is read.
 *
 * **Recorded before it is handed over, and durably.** The agent emits nothing for a steer; this
 * writes `steer.applied` under the turn reading it — after every event the agent emitted before
 * this step, since they share the sink — and drains before returning, so the log says a steer was
 * read before any model has read it. A drain that fails throws, and the turn fails as it would on
 * any other event it could not record.
 *
 * A queue that cannot be asked is not that: the next step asks again. Usually the steers are
 * still waiting for it, but not always — a take that committed and whose answer was lost on the
 * way back has marked them read with no event, and nothing offers those back (ADR-0028 D4).
 */
function steeringFor(
  steering: RequestSteering,
  scope: TurnScope,
): NonNullable<AgentTurnRequest["steering"]> {
  return {
    take: async () => {
      let steers: Steer[];
      try {
        steers = await steering.take();
      } catch (error) {
        getLogger().warn({ err: error }, "could not read waiting steers; asking at the next step");
        return [];
      }
      if (steers.length === 0) return steers;
      for (const steer of steers)
        scope.emit("steer.applied", { steerId: steer.id, text: steer.text });
      await scope.sink.drain();
      return steers;
    },
  };
}

/**
 * The turn a failed check prompts.
 *
 * The prompt is written down as a `user.message` like any other, and *that is deliberate*: it
 * is what the model was asked, the transcript is the record of what was asked, and a second
 * event type for it would leave every replay, every context build and every chat pane with two
 * shapes to handle. What distinguishes it is `turn.started`'s source, which is one field on an
 * event the log already carries.
 */
export async function repair(
  core: RuntimeCore,
  options: {
    requestId: string;
    jobId: string;
    settings: TurnSettings;
    scope: TurnScope;
    sandboxId: string;
    failed: CheckFailure;
    previewPort: number | null;
    attempt: number;
    job: JobContext;
  },
): Promise<TurnOutcome> {
  const { settings, scope, sandboxId, failed, attempt, job } = options;
  const prompt = repairPrompt({ failed, attempt });

  getLogger().info({ check: failed.name, attempt }, "repairing a failed check");

  // Read before the prompt is logged, for the same reason the user's turn does it: the
  // context engine appends this turn's own message itself.
  const history = await scope.history.read();
  scope.emit("user.message", {
    text: prompt,
    repair: { requestId: options.requestId, jobId: options.jobId },
  });
  await scope.sink.drain();

  return await runAttempt(core, {
    settings,
    scope,
    sandboxId,
    previewPort: options.previewPort,
    prompt,
    promptSource: "verification",
    commitSubject: repairCommitSubject(failed, attempt),
    history,
    job,
  });
}
