/**
 * What one turn is allowed to spend.
 *
 * A model that misreads a build error can ask for the same tool forever, and nothing in the
 * loop notices: every individual round trip looks reasonable. The cost of that is real money
 * and a chat pane that never finishes, so a turn carries a ceiling on both round trips and
 * tokens.
 *
 * The verdict carries the `turn.failed` payload rather than a flag, because there is exactly
 * one thing a caller does when a budget runs out and re-deriving the reason at each call site
 * is how two of them end up disagreeing. Whoever drives the loop emits what it is handed.
 *
 * Deciding *when* to check is deliberately not this object's business: a check is cheap, but
 * a turn killed in the middle of a tool batch leaves tool calls unanswered, so the loop looks
 * at its own boundaries.
 */

import type { TurnBudgetKind, TurnFailureReason } from "@nap/shared/events";
import type { BilledWeights, LLMTurn, TokenUsage } from "@nap/shared/ports/llm-provider";
import { billedTokens, FALLBACK_BILLED_WEIGHTS } from "@nap/shared/usage";

/**
 * Round trips through the model in one turn.
 *
 * High enough that a genuine multi-file feature — read a few files, write them, run the
 * build, fix what it says — never touches it; low enough that a loop costs a minute and not
 * an afternoon.
 */
export const DEFAULT_MAX_STEPS = 40;

/**
 * Billed tokens across the whole turn: every request's input and output, each charged at what
 * its model bills it at (`MODEL_BILLED_WEIGHTS` in `@nap/shared/usage`), in units of one uncached
 * input token. So it is a ceiling on money — this many times the model's input price — rather
 * than on how much text went past.
 *
 * Several times the context budget rather than equal to it: the context engine caps what one
 * request may carry, and a turn is many requests. This is the ceiling on their sum.
 *
 * Sized so the step limit is what stops ordinary work. A turn that re-reads a 30k-token
 * context from the cache, grows it a step at a time and writes a little each step spends about
 * half of this in `DEFAULT_MAX_STEPS` round trips; the same turn with its cache missing on
 * every request runs out near the middle of them, and one writing 16k tokens a step sooner
 * still. `budget.test.ts` pins all three. It was 400k when every token counted the same, and
 * that stopped the cached turn at its eleventh step.
 */
export const DEFAULT_MAX_TOKENS = 1_000_000;

/**
 * What a turn's usage is charged at: the weights its provider gave it, or the fallback, which
 * charges at least what any known model would. The model is the provider's to resolve, so nothing
 * here reads a model name.
 */
export function weightsOf(turn: LLMTurn): BilledWeights {
  return turn.billedWeights ?? FALLBACK_BILLED_WEIGHTS;
}

/**
 * A `turn.failed` payload, so the caller has nothing left to construct. Narrower than the event's
 * schema in one way: a budget failure must say which budget, though an old row may not.
 */
export type TurnFailure =
  | { reason: Exclude<TurnFailureReason, "budget_exceeded">; message: string }
  | { reason: "budget_exceeded"; message: string; budget: TurnBudgetKind };

export type BudgetVerdict = { ok: true } | { ok: false; failure: TurnFailure };

export type TurnBudgetOptions = {
  maxSteps?: number;
  maxTokens?: number;
};

export class TurnBudget {
  readonly #maxSteps: number;
  readonly #maxTokens: number;
  #steps = 0;
  #tokens = 0;

  constructor(options: TurnBudgetOptions = {}) {
    this.#maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;

    // A non-positive limit means no turn can ever run, which is a wiring mistake rather
    // than a budget — so it gets a stack trace, not a typed failure.
    if (this.#maxSteps < 1 || this.#maxTokens < 1) {
      throw new Error(
        `turn budget must be positive, got ${this.#maxSteps} steps and ${this.#maxTokens} tokens`,
      );
    }
  }

  /** One round trip through the model. */
  recordStep(): void {
    this.#steps += 1;
  }

  /**
   * Adds what one call cost, at what it was billed.
   *
   * Takes the whole usage rather than a total so no call site gets to decide which part
   * counts. A turn re-sends its conversation on every round trip and most of it comes back
   * from the cache at a tenth of the price; charging that at face value is what used to end
   * turns a third of the way to their step limit.
   *
   * The weights are those of the model that produced the usage — the `billedWeights` of the turn
   * it came from — since one turn's calls can run on several models: a fallback, a helper.
   */
  recordUsage(usage: TokenUsage, weights: BilledWeights): void {
    this.#tokens += billedTokens(usage, weights);
  }

  /** Whole tokens: the weights make the running total fractional, and nobody reads a fraction. */
  spent(): { steps: number; tokens: number } {
    return { steps: this.#steps, tokens: Math.round(this.#tokens) };
  }

  remaining(): { steps: number; tokens: number } {
    return {
      steps: Math.max(0, this.#maxSteps - this.#steps),
      tokens: Math.max(0, Math.floor(this.#maxTokens - this.#tokens)),
    };
  }

  /** Steps are reported before tokens, so a turn over both limits still fails once. */
  check(): BudgetVerdict {
    if (this.#steps > this.#maxSteps) {
      return exceeded(
        "steps",
        `step budget exceeded: ${this.#steps} model round trips, limit ${this.#maxSteps}`,
      );
    }
    if (this.#tokens > this.#maxTokens) {
      return exceeded(
        "tokens",
        `token budget exceeded: ${Math.round(this.#tokens)} billed tokens spent, limit ${this.#maxTokens}`,
      );
    }
    return { ok: true };
  }
}

function exceeded(budget: TurnBudgetKind, message: string): BudgetVerdict {
  return { ok: false, failure: { reason: "budget_exceeded", message, budget } };
}
