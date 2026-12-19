/**
 * What a transcript is made of: the items `buildTranscript` (`transcript.ts`) folds an event
 * log into, and the parts they share. Read by the fold, by `timeline.ts` and by every
 * component that draws an item.
 */

import type {
  PlanIntent,
  PlanItem,
  QuestionOption,
  SubagentOutcome,
  SubagentProfile,
} from "@nap/shared/agent-plan";
import type { NapEventOf, PromptSource, ToolName } from "@nap/shared/events";
import type { MediaAttachment } from "@nap/shared/media";
import type { PlanStatus } from "@nap/shared/plan-mode";
import type { AppTestState } from "../computer/app-test-state.ts";

export type FileChange = {
  path: string;
  changeType: NapEventOf<"file.changed">["payload"]["changeType"];
  diff: string;
  added: number;
  removed: number;
};

type StepStatus = "running" | "ok" | "failed";

export type HelperRun = {
  subagentId: string;
  profile: SubagentProfile;
  task: string;
  outcome: "running" | SubagentOutcome;
  summary: string | null;
  toolCalls: number;
};

/** The project skill a `skill` call loaded, as its `skill.loaded` said (ADR-0029). */
export type LoadedSkill = Omit<NapEventOf<"skill.loaded">["payload"], "toolCallId">;

/**
 * Who a block of prose came from.
 *
 * `verifier` is not a third speaker in the conversation — it is the same `user.message` event
 * every prompt is, written by the runtime instead of by a person (docs/adr/0006). It is told
 * apart in the fold (`transcript.ts`) rather than in the component because the distinction is
 * a fact about the log, and it is the whole of what makes a repair read as the system correcting
 * itself rather than as the app talking to itself in the user's voice.
 */
type Speaker = "user" | "agent" | "verifier";

export type CompactionItem = {
  kind: "compaction";
  key: number;
  id: string;
  turnId: string;
  trigger: NapEventOf<"compaction.started">["payload"]["trigger"] | null;
  startedAt: string | null;
} & (
  | { status: "running" }
  | ({ status: "completed"; finishedAt: string } & NapEventOf<"compaction.completed">["payload"])
  | ({ status: "failed"; finishedAt: string } & NapEventOf<"compaction.failed">["payload"])
);

export type TranscriptItem =
  | {
      kind: "message";
      key: number;
      from: Speaker;
      text: string;
      attachments?: MediaAttachment[] | undefined;
      /** Whether this prompt asked for a plan or approved one, so the bubble can say so. */
      plan?: PlanIntent | undefined;
    }
  | CompactionItem
  | { kind: "app-test"; key: number; test: AppTestState }
  | { kind: "thinking"; key: number; text: string }
  | {
      kind: "step";
      key: number;
      /** When the call was made, for the time a row shows on hover. */
      at: string;
      toolCallId: string;
      toolName: ToolName;
      input: Record<string, unknown>;
      status: StepStatus;
      /** What the tool told the model. Empty until the result arrives. */
      output: string;
      /** Everything `run_command` printed, in the order it printed it. */
      streamed: string;
      files: FileChange[];
      frame?: NapEventOf<"computer.screenshot">;
      desktop?: { state: "starting" | "ready"; at: string };
      /** What a `run_subagent` call handed off, and how it ended — a helper's own calls are not logged. */
      helper?: HelperRun;
      /** Which skill a `skill` call loaded. Read from its own event, never from the call's input. */
      skill?: LoadedSkill;
    }
  /**
   * The agent's checklist, one per turn, drawn where it last changed so it stays beside the work
   * it describes. Keeps the key it was first drawn under, so the list updates rather than remounts.
   */
  | { kind: "plan"; key: number; turnId: string; items: PlanItem[] }
  /**
   * A question the agent ended its turn on. `answer` is the next thing the person said, which is
   * what answered it whether or not they clicked an option; `null` while it is still open.
   */
  | {
      kind: "question";
      key: number;
      question: string;
      options: QuestionOption[];
      multiSelect: boolean;
      answer: string | null;
      /**
       * Whether a plan mode turn asked it. Its answer then goes out as another plan mode message:
       * the person asked for nothing to be built, and clicking an option must not change that.
       */
      planning: boolean;
    }
  /**
   * A plan mode turn's proposal (ADR-0025). `status` is `planStates`'s answer over the whole log,
   * the same fold the runtime refuses a stale approval by, so a card that offers Approve is a card
   * the server will accept an approval for. Only `awaiting` is actionable; every other status is
   * drawn settled, which is what replaying an old session shows.
   */
  | {
      kind: "proposed-plan";
      key: number;
      turnId: string;
      title: string;
      plan: string;
      status: PlanStatus;
    }
  /**
   * A message the person sent while a turn ran (ADR-0028), drawn as theirs wherever it landed.
   *
   * `read` is drawn where the agent read it, which is the point of drawing it at all: everything
   * above it the agent did without it. `dropped` is drawn where it was given up, offering the words
   * back. The other three have not landed yet and are drawn after everything else — `waiting`
   * while the request it joined is still running, `queued` once that request has ended (it becomes
   * a turn of its own, behind whatever runs now), and
   * `undelivered` once the session has been seen idle with it still unanswered. A steer that became
   * the next turn is not drawn as a steer at all: that turn's prompt is the same words.
   */
  | {
      kind: "steer";
      key: number;
      steerId: string;
      text: string;
      status: SteerStatus;
      reason?: "stopped" | "interrupted";
      /** The plan intent of the turn it was sent to, so sending it again plans rather than builds. */
      retryPlan?: PlanIntent | undefined;
    }
  | { kind: "computer-recording"; key: number; text: "Started recording" | "Stopped recording" }
  | { kind: "files"; key: number; files: FileChange[] }
  | { kind: "preview"; key: number; url: string; port: number }
  /**
   * The fact that the app stopped being served, and when.
   *
   * `superseded` means the project came back up afterwards, which makes this one history
   * rather than news. Both are kept — the chronology is real and a reader listening to the log
   * should hear it — but only the one that still describes the project is drawn: a project put
   * away and reopened five times over an afternoon otherwise stacks five identical lines in the
   * transcript, each contradicted by an event a few minutes later that renders as nothing.
   */
  | { kind: "preview-stopped"; key: number; superseded: boolean }
  | { kind: "notice"; key: number; level: "info" | "warning"; text: string }
  /** `at` on both ends is what a finished turn's "Worked for" is measured between. */
  | { kind: "turn-start"; key: number; at: string; source: PromptSource }
  | ({ kind: "turn-end"; key: number; at: string } & TurnOutcome);

export type SteerStatus = "waiting" | "queued" | "read" | "dropped" | "undelivered";

/** The statuses of a steer that has not landed, which are drawn after everything else. */
export const UNLANDED_STEERS: ReadonlySet<SteerStatus> = new Set([
  "waiting",
  "queued",
  "undelivered",
]);

type TurnOutcome =
  | {
      outcome: "completed";
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
      commitSha: string | null;
    }
  | {
      outcome: "failed";
      turnId: string;
      reason: NapEventOf<"turn.failed">["payload"]["reason"];
      message: string;
      /**
       * The message that started *this* turn, so a retry re-sends the right one.
       *
       * Carried here rather than looked up by the component: by the time a second turn has
       * failed, "the last user message in the log" is a different message from the one that
       * began the turn being retried. Undefined when the log cannot identify the request.
       * A verification turn deliberately retries the user request it was repairing.
       */
      retryMessage: string | undefined;
      retryAttachments?: MediaAttachment[] | undefined;
      /**
       * Whether the retried prompt asked for or approved a plan. A plan mode turn retried as an
       * ordinary one would build what nobody approved, so the intent goes back with the words.
       */
      retryPlan?: PlanIntent | undefined;
      /**
       * The app test the retried prompt fixes. A Fix it retried without it would open a job whose
       * goal is the repair prompt, and the next test would be judged against that.
       */
      retryFixesTest?: string | undefined;
      /** A matching immediate compaction terminal, or the running compaction this failure ends. */
      compactionFailureKey?: number;
    };
