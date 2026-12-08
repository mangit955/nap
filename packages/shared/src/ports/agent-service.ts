/**
 * Drives the model loop for exactly one turn.
 *
 * It streams, executes the sandbox-proxy tools, and emits typed events. It does not
 * persist anything, touch git, manage sandbox lifecycle, or assemble prompts — those
 * belong to the `Runtime` and the `ContextEngine` respectively.
 *
 * Events go out through `onEvent` without a `seq`: sequence numbers come from the
 * `EventStore`, and an emitter that invented its own would break replay ordering.
 */

import type { ComputerAnnotation } from "../computer.ts";
import type { PromptSource } from "../events.ts";
import type { DiffStat } from "../git-protocol.ts";
import type { Effort } from "../model-lines.ts";
import type { Result } from "../result.ts";
import type { BuiltContext } from "./context-engine.ts";
import type { PendingEvent } from "./event-store.ts";
import type { ModelCredentials } from "./llm-provider.ts";
import type { ObjectStore } from "./object-store.ts";
import type { DesktopAction, SandboxDesktop } from "./sandbox-desktop.ts";
import type { SandboxManager } from "./sandbox-manager.ts";
import type { Steer } from "./steer-queue.ts";

/**
 * Whose machine a turn's commands run on. `sandbox` is a person's project in a Nap sandbox;
 * `task` is a benchmark task's machine, built by a harness for one task and thrown away after its
 * checks run, where installing packages and writing anywhere are the job. The command guard's rules
 * differ between the two (`packages/agent/src/safety/commands.ts`).
 */
export type TurnMachine = "sandbox" | "task";

export type AgentTurnRequest = {
  /**
   * Absent is `sandbox`, so every product turn keeps the product's guard without saying so. Only
   * `runTaskTurn` sets `task`, and a test there fails if it stops.
   */
  machine?: TurnMachine | undefined;
  compactContext?: import("../compaction.ts").CompactContext;
  operation?: "compact";
  sessionId: string;
  turnId: string;
  sandboxId: string;
  context: BuiltContext;
  sandbox: SandboxManager;
  computer?:
    | {
        desktop: SandboxDesktop;
        objects: ObjectStore;
        projectId: string;
        devServerUrl: string;
        /** Makes the call identity durable before its screenshot object exists. */
        beforeStore: () => Promise<void>;
        annotate?: (annotation: ComputerAnnotation) => Promise<Result<void, { message: string }>>;
        beforeAction?: (action: DesktopAction) => Result<void, { message: string }>;
        afterAction?: (action: DesktopAction, succeeded: boolean) => void;
        screenshotStored?: (toolCallId: string) => void;
        /** Only images included in a model request can qualify a verdict. */
        stopped?: () => boolean;
        delivered?: (toolCallIds: readonly string[]) => void;
      }
    | undefined;
  /**
   * Who prompted this turn, for the `turn.started` this component writes. Absent is the user.
   *
   * Carried rather than inferred: the prompt itself is already in `context`, indistinguishable
   * from any other, and only the caller that composed it knows where it came from.
   */
  promptSource?: PromptSource | undefined;
  /**
   * `plan` runs the turn in plan mode: read-only tools, and it ends by proposing a plan rather
   * than changing anything (ADR-0025). Absent is an ordinary turn. Chosen per prompt by whoever
   * sent it, so it is carried like `promptSource` rather than configured on the service.
   */
  mode?: "plan" | undefined;
  /**
   * Messages the person sent while this turn runs (ADR-0028). `take` hands over the ones not read
   * yet, each already recorded in the log at the point it is being read; the loop asks only between
   * model calls, and only with a step left to answer. Absent, the turn hears nothing until it ends,
   * and whatever was sent becomes the next turn.
   */
  steering?: { take(): Promise<readonly Steer[]> } | undefined;
  /** Called for each event as it happens, before it has been persisted. */
  onEvent: (event: PendingEvent) => void;
  /** Cancellation mid-turn must stop tool execution, not just ignore the result. */
  signal?: AbortSignal;
  /**
   * Which model to run this turn on. Absent is the deployment's default.
   *
   * Resolved long before it arrives here — the route turns the line somebody picked into a
   * version, because an unchecked model id from a request body is somebody else spending your
   * money.
   */
  model?: string | undefined;
  /** How hard the model thinks on this turn, and on any helper that runs on the turn's model. */
  effort?: Effort | undefined;
  /**
   * Whose account pays for this turn. Absent is the deployment's own.
   *
   * Passed straight through to `LLMProvider.startTurn` and read nowhere else in this
   * component — it must not reach an event, a log line or a tool. See the rule in
   * `docs/gotchas/api.md`: everything a turn emits is durable and readable, and a credential that
   * lands in the `events` table is a secret with the retention of a chat transcript.
   */
  credentials?: ModelCredentials | undefined;
  /**
   * Run after the model stops, before the turn is reported complete.
   *
   * `turn.completed` carries the commit its changes landed in, but committing is the
   * caller's job — so the caller supplies a closure and this component awaits it. That is
   * what lets the event hold a real sha without git appearing anywhere in the agent: the
   * only alternative was to always report `null`, which the event contract reads as "the
   * turn changed no files".
   *
   * Absent, the turn completes with no commit, which is what a caller that does not
   * version the workspace means. Not called for a turn that ended awaiting approval of a plan:
   * nothing was meant to change, so there is nothing to commit.
   */
  finalize?: () => Promise<{ commitSha: string | null; diff?: DiffStat | null }>;
};

export interface AgentService {
  runTurn(request: AgentTurnRequest): Promise<void>;
}
