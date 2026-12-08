import type { ProposedPlan } from "../agent-plan.ts";
import type { MediaAttachment } from "../media.ts";
import type { SkillIndex } from "../skills.ts";
/**
 * Assembles what the model sees, and owns the context token budget.
 *
 * It does not call the model and does not decide when a turn ends — it produces a
 * system prompt and a message list, and nothing more. `estimatedTokens` is part of the
 * output because the budget is this component's responsibility: a caller should be able
 * to assert the budget was respected without re-deriving it.
 */

import type { StoredEvent } from "./event-store.ts";
import type { LLMMessage } from "./llm-provider.ts";
import type { MemoryProvider } from "./memory-provider.ts";
import type { SandboxManager } from "./sandbox-manager.ts";

/**
 * A verification failure the job has already seen.
 *
 * The field that earns its keep is `output`: telling a model *what the checks said the last
 * time it tried* is the difference between a second attempt and a repeat of the first. It is
 * the same data `verification.completed` carries, narrowed to what a prompt can use.
 */
export type FailedAttempt = {
  /** The check that said no, as the project names it — `typecheck`, `test`, `preview`. */
  check: string;
  /** Why, in a few words: the exit code, usually. */
  detail: string;
  /** What it printed, already budgeted by whoever ran it. `null` when it failed silently. */
  output: string | null;
};

/**
 * The job this turn belongs to, as far as the prompt is concerned.
 *
 * Handed in like `history` is, and for the same reason: the component that owns the token
 * budget must not also own a fold over the event log. The caller has the log; this is what it
 * adds up to (`@nap/shared/job-state`, docs/adr/0006).
 */
export type JobContext = {
  /** What was asked, as the prompt that opened the job put it. */
  objective: string;
  /**
   * Verification failures already seen on this job, oldest first.
   *
   * Empty on the turn that opens a job. On a repair turn the last entry is the failure being
   * repaired now, and the ones before it are attempts that have already been made and did not
   * work — which is the half of this the model cannot derive for itself.
   */
  attempts: readonly FailedAttempt[];
  /**
   * The plan the person approved, when this job carries one out (ADR-0025). Rendered on every turn
   * of the job, repairs included, and never cut to fit.
   */
  plan?: ProposedPlan | undefined;
};

/** How long a benchmark task has, as the harness that will stop it counts it. */
export type TaskTimeLimit = {
  /** The whole limit, from the moment the harness started the agent. */
  seconds: number;
  /** When it runs out, as an ISO timestamp. */
  endsAt: string;
};

export type ContextRequest = {
  /** Rebuild an active loop without appending its request a second time. */
  continuation?: boolean;
  sessionId: string;
  sandboxId: string;
  /**
   * What the workspace is. Absent is a Nap project on the starter template; `repository` is an
   * imported GitHub repository; `task` is a benchmark task's machine, which Nap did not build and
   * whose result is judged by checks the agent never sees (ADR-0035).
   */
  workspace?: "repository" | "task";
  /**
   * How long a `task` workspace has before its harness stops the agent, when the harness said.
   * Ignored for any other workspace, which nothing stops on a clock.
   */
  timeLimit?: TaskTimeLimit | undefined;
  /** The message this turn is being built for. */
  userMessage: string;
  /** `plan` builds a plan mode turn's prompt (ADR-0025). Absent is an ordinary turn. */
  mode?: "plan" | undefined;
  /** The resolved selection. Unknown or absent models receive text-only context. */
  model?: string | undefined;
  attachments?: MediaAttachment[] | undefined;
  /**
   * The job this turn belongs to, when the caller tracks one. Absent for a caller that does
   * not — the assembled prompt is then exactly what it was before jobs existed.
   */
  job?: JobContext;
  /**
   * Everything that has already happened in this session, oldest first.
   *
   * Handed in rather than read here, because the caller already holds the event log and an
   * assembler that performs no I/O is one whose truncation behaviour can be driven by a
   * literal array. The alternative — taking an `EventStore` — would make the component that
   * owns the token budget also own a database round trip, and would put a fake store in the
   * path of every test about which messages survive a budget.
   */
  history: StoredEvent[];
  /**
   * Where the sandbox holds the conversation the latest compaction summary replaced, when the
   * runtime has just written or confirmed it. Absent means the agent must not be sent there.
   *
   * Handed in because keeping that file current writes to the sandbox, and the component that
   * owns the budget has no side effects on it. The runtime writes it; this only decides what
   * the model is told.
   */
  historyFile?: string | undefined;
  sandbox: SandboxManager;
  memory: MemoryProvider;
};

export type BuiltContext = {
  /** Application-owned instructions, excluding file listings, memories and quoted checks. */
  trustedInstructions?: string;
  budgetTokens?: number;
  needsCompaction?: boolean;
  systemPrompt: string;
  messages: LLMMessage[];
  /** Estimated input cost. Essential instructions can exceed the budget; the loop must compact or stop. */
  estimatedTokens: number;
  /**
   * The system prompts a turn's helpers run under, one per profile. Absent means this turn may
   * not start helpers — the prompts are assembled here like every other, and the agent offers
   * delegation only when it has been handed them (ADR-0020).
   */
  subagentPrompts?: { explore: string; general: string } | undefined;
  /**
   * Whether the project's root rules file is new to the model. True for an imported repository,
   * whose root `AGENTS.md` nothing else carries; false for a Nap project, whose root brief is
   * already in the system prompt.
   */
  rootRules?: boolean | undefined;
  /**
   * The project's skills as this build found them (ADR-0029). The agent's `skill` tool looks a
   * name up here first, and the listing the model reads was rendered from the same index.
   *
   * `announce` is whether the index differs from the last `skills.discovered` in the session, so
   * the turn records it. Decided here because this is the component handed the log; the agent
   * writes the event, since it writes every event of the turn after `turn.started`.
   */
  skills?: { index: SkillIndex; announce: boolean } | undefined;
  /**
   * How a message the person sent mid-turn is put to the model (ADR-0028) — the same words the
   * engine replays it with from the log. Absent, the turn is offered no steers: a caller that
   * cannot say how one reads has no business handing one over, and they wait to become the next
   * turn instead.
   */
  renderSteer?: ((text: string) => string) | undefined;
};

export interface ContextEngine {
  build(request: ContextRequest): Promise<BuiltContext>;
}
