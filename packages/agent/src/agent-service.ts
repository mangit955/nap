/**
 * The agent: the service a runtime asks to run one turn.
 *
 * It holds only what every turn shares, its options. A turn's own state is a `Turn`
 * (`turn.ts`), made fresh for each call, with the loop and why it is shaped as it is.
 */

import type { SubagentProfile } from "@nap/shared/agent-plan";
import type { AgentService, AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import type { Schedule } from "./delta-stream.ts";
import type { TurnHook } from "./hooks/hook.ts";
import type { TurnBudgetOptions } from "./safety/budget.ts";
import { Turn } from "./turn.ts";

export { DEFAULT_RETRY_DELAY_MS } from "./turn.ts";

export type AgentServiceOptions = {
  provider: LLMProvider;
  /** Per-turn ceilings. Defaults come from ./safety/budget.ts. */
  budget?: TurnBudgetOptions;
  testBudget?: TurnBudgetOptions;
  /** Injected so a test can assert on whole events rather than on everything but the clock. */
  now?: () => string;
  /** Injected for the same reason, for the duration `turn.completed` reports. */
  clock?: () => number;
  /** Injected so a test can close a streaming window without waiting it out. */
  schedule?: Schedule;
  /**
   * A model to continue on when the turn's own model refuses or stays unavailable, already on the
   * deployment's allowlist. Used only when the deployment is paying: a person's own key may not
   * reach it.
   */
  fallbackModel?: string | undefined;
  /**
   * What each helper profile runs on when the deployment is paying. Absent, or on a person's own
   * key, a helper runs on the turn's model — the only one that key is known to reach.
   */
  subagentModels?: Partial<Record<SubagentProfile, string>> | undefined;
  /** How long a transient model failure waits before one more attempt. */
  retryDelayMs?: number;
  /** Further hooks, after the built-in ones. For a composition, and for tests. */
  hooks?: ((request: AgentTurnRequest) => TurnHook[]) | undefined;
};

export class NapAgentService implements AgentService {
  readonly #options: AgentServiceOptions;
  readonly #budget: TurnBudgetOptions;
  readonly #testBudget: TurnBudgetOptions;
  readonly #now: () => string;
  readonly #clock: () => number;

  constructor(options: AgentServiceOptions) {
    this.#options = options;
    this.#budget = options.budget ?? {};
    this.#testBudget = { maxSteps: 30, maxTokens: 160_000, ...options.testBudget };
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#clock = options.clock ?? (() => Date.now());
  }

  async runTurn(request: AgentTurnRequest): Promise<void> {
    await new Turn(
      request,
      this.#options,
      request.promptSource === "test" ? this.#testBudget : this.#budget,
      this.#now,
      this.#clock,
    ).run();
  }
}
