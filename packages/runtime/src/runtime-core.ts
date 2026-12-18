/**
 * What the parts of `SingleAgentRuntime` share: the state a runtime call works within (a turn's
 * scope, a job in flight), and how a call opens one. The lifecycle's rules are on the runtime
 * itself, in `single-agent-runtime.ts`.
 */

import type { ProposedPlan } from "@nap/shared/agent-plan";
import type { NapEvent, NapEventOf } from "@nap/shared/events";
import { addLogContext } from "@nap/shared/logging";
import type { Effort } from "@nap/shared/model-lines";
import type { FailedAttempt } from "@nap/shared/ports/context-engine";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import type { ModelCredentials } from "@nap/shared/ports/llm-provider";
import type { QueueLeaseIdentity } from "@nap/shared/ports/project-computer-access";
import type { TurnOutcome } from "@nap/shared/ports/runtime";
import type { SessionRecord } from "@nap/shared/ports/session-store";
import type { RequestSteering } from "@nap/shared/ports/steer-queue";
import type { RestoreDeps } from "./acquire-sandbox.ts";
import { EventSink } from "./event-sink.ts";
import { SessionHistory } from "./session-history.ts";
import type { SingleAgentRuntimeOptions } from "./single-agent-runtime.ts";
import type { CheckFailure } from "./verify-turn.ts";

/**
 * What every part of a runtime call reads: its options, and the defaults resolved from them once,
 * when the runtime is built.
 */
export type RuntimeCore = {
  readonly options: SingleAgentRuntimeOptions;
  readonly now: () => string;
  readonly newTurnId: () => string;
  readonly previewPort: number;
  readonly previewTimeoutMs: number;
  readonly previewRecheckMs: number;
  readonly sandboxTtlMs: number;
  readonly restore: RestoreDeps | null;
};

export type Payload<T extends NapEvent["type"]> = NapEventOf<T>["payload"];

/**
 * What a turn or a resume works within: whose project it is, where its events go, and which
 * turn they belong to.
 *
 * A job is several turns through one sink — the prompt, then up to three repairs — so the
 * `turnId` is on the scope rather than on the sink, and each repair gets a scope of its own.
 */
export type TurnScope = {
  sandboxStopped?: boolean;
  session: SessionRecord;
  sink: EventSink;
  /**
   * The log as this runtime call has read it. Shared by every turn of the job, like the sink,
   * so a repair tops up what the prompt's turn read instead of reading the session again.
   */
  history: SessionHistory;
  turnId: string;
  emit: <T extends NapEvent["type"]>(type: T, payload: Payload<T>) => void;
};

/**
 * Everything a turn of a job is run with apart from its prompt.
 *
 * Narrower than `TurnRequest` because a continued job has no message: what it inherits from
 * whoever opened the project is the signal, the model and whose account pays, and nothing else.
 */
export type TurnSettings = {
  lease?: QueueLeaseIdentity | undefined;
  /** The request's steering, read by every turn it runs; see `TurnRequest`. */
  steering?: RequestSteering | undefined;
  work?: { stopped: boolean };
  sessionId: string;
  signal?: AbortSignal | undefined;
  model?: string | undefined;
  effort?: Effort | undefined;
  credentials?: ModelCredentials | undefined;
  workspace?: "repository";
};

/**
 * A job in flight, and what it is doing right now.
 *
 * Mutable, and held by whoever started it: the loop moves `turn` on with each repair and clears
 * `open` when it writes the `job.completed`, and the caller's catch has to be able to read both
 * — a throw can land between one turn ending and the next beginning.
 */
export type JobRun = {
  /** The request stays fixed while turn advances through verification repairs. */
  requestId: string;
  settings: TurnSettings;
  session: SessionRecord;
  sink: EventSink;
  sandboxId: string;
  jobId: string;
  objective: string;
  /** The approved plan this job carries out, for every turn of it (ADR-0025). */
  plan?: ProposedPlan | undefined;
  /** Failures already responded to, oldest first — the one thing a repair cannot rederive. */
  attempts: FailedAttempt[];
  /** Repair turns already spent. Non-zero for a job a restart is continuing. */
  repairs: number;
  /** The turn the job is running right now. */
  turn: TurnScope;
  /** False once a `job.completed` has been written for it. */
  open: boolean;
  previewPort: number | null;
};

/**
 * What a job leaves to do after its rounds, carried across them by `driveJob`.
 */
export type JobTail = {
  /**
   * The snapshot of the newest round that committed. At most one is ever in flight, because the
   * next round does not begin until it has settled.
   */
  preserving: Promise<void>;
  /** Whether any round this loop ran committed — the one thing worth a new picture. */
  changed: boolean;
};

/**
 * Where the loop is picked up: after a turn this process just ran, or at whatever a restart
 * found in the log. See `continue-job.ts`.
 */
export type JobEntry = {
  /** The turn to arbitrate — or, for a continued job, the commit it left behind. */
  outcome: TurnOutcome;
  /** A failure already recorded, to repair from without asking the project again. */
  failed: CheckFailure | null;
  /** Whether the first round writes its own `verification.started`. */
  announce: boolean;
  /**
   * Whether that first arbitration follows a turn this loop ran, and so has work to snapshot
   * and something new to photograph. False for a continuation: it is arbitrating a commit that
   * was preserved before the process died.
   */
  fresh: boolean;
};

/**
 * What a turn and a resume both start with: the session, the log context, and somewhere to put
 * events.
 *
 * `null` when there is no such session — the caller turns that into its own kind of failure,
 * because a turn reports one and a resume reports the other. **Neither emits an event for it:**
 * an event needs a session to belong to, and there is nobody subscribed to one that was never
 * opened.
 */
export async function openScope(
  core: RuntimeCore,
  sessionId: string,
  turnId: string,
): Promise<TurnScope | null> {
  const session = await core.options.sessions.get(sessionId);
  if (session === null) return null;

  // Known only now, and worth having on every line below: a project is what an operator is
  // asked about, and a session is an implementation detail of one.
  addLogContext({ projectId: session.projectId });

  const sink = new EventSink(core.options.events, core.options.bus);
  const history = new SessionHistory(core.options.events, sessionId);

  return scopeFor(core, session, sink, history, sessionId, turnId);
}

/** The same session, sink and history, under a different turn — what a repair runs in. */
export function scopeFor(
  core: RuntimeCore,
  session: SessionRecord,
  sink: EventSink,
  history: SessionHistory,
  sessionId: string,
  turnId: string,
): TurnScope {
  const emit = <T extends NapEvent["type"]>(type: T, payload: Payload<T>): void => {
    sink.emit({ type, payload, sessionId, turnId, createdAt: core.now() } as PendingEvent);
  };

  return { session, sink, history, turnId, emit };
}
