/**
 * A turn's context against its ceilings: measuring it before a step, and compacting it when it
 * no longer fits. Each function takes the `Turn` itself, whose state it reads and writes in
 * place, so the loop in `turn.ts` sees every change.
 */

import { estimateContextTokens } from "@nap/shared/compaction";
import { pruneComputerImages } from "@nap/shared/computer-context";
import type { LLMRequest, LLMTurnResult } from "@nap/shared/ports/llm-provider";
import { addUsage, billedTokens } from "@nap/shared/usage";
import { CANCELLED, stopAware } from "./cancellation.ts";
import { weightsOf } from "./safety/budget.ts";
import type { Turn } from "./turn.ts";

export async function checkContext(turn: Turn): Promise<string | undefined> {
  const ceiling = turn.request.context.budgetTokens;
  if (ceiling === undefined) return;
  const input = turn.estimate();
  turn.emit({
    type: "context.usage",
    payload: {
      inputTokens: input,
      source: "estimated",
      budgetTokens: ceiling,
      windowTokens: turn.llm.contextWindowTokens ?? null,
    },
  });
  const headroom = turn.headroom();
  const windowPressure =
    turn.llm.contextWindowTokens !== undefined && input + headroom >= turn.llm.contextWindowTokens;
  // Only the context's size, never what is left of the budget. A budget running low is not
  // a context that is full: re-reading a settled conversation from the cache is the cheapest
  // request a turn makes, and compacting it costs a blocking, uncached summary and then a
  // cold cache — more than the reads it was meant to save. A turn spending too much is the
  // budget's to stop, and it does.
  const pressure =
    input + headroom >= ceiling ||
    windowPressure ||
    (turn.request.context.needsCompaction && turn.budget.spent().steps === 0);
  if (
    pressure &&
    (input >= ceiling ||
      windowPressure ||
      turn.budget.spent().steps - turn.lastCompactionStep >= 3) &&
    turn.budget.remaining().steps > 1
  ) {
    const result = await compact(turn, "automatic");
    if (!result.ok && turn.llm.compact !== undefined) return result.message;
  }
  return undefined;
}

export async function compact(
  turn: Turn,
  trigger: "manual" | "automatic",
): Promise<{ ok: true } | { ok: false; message: string }> {
  turn.lastCompactionStep = turn.budget.spent().steps;
  if (turn.request.compactContext === undefined)
    return { ok: false, message: "Context compaction is unavailable for this session." };
  const complete = async (request: LLMRequest): Promise<LLMTurnResult> => {
    const estimate = estimateContextTokens(request);
    const remaining = turn.budget.remaining();
    const availableTokens = turn.helpers?.availableTokens() ?? remaining.tokens;
    const reserve = trigger === "automatic" ? 4_096 : 0;
    const outputTokens = request.maxOutputTokens ?? 4_096;
    // Two different numbers: how big the request is, which a window must hold, and what it
    // costs, which the budget must cover. A summary request is never a cache hit — its prompt
    // is not the conversation's — so its input is priced uncached.
    const size = estimate + outputTokens;
    const priced = { inputTokens: estimate, outputTokens };
    const cost = billedTokens(priced, weightsOf(turn.llm));
    if (remaining.steps <= (trigger === "automatic" ? 1 : 0) || cost + reserve > availableTokens)
      throw new Error("Not enough turn budget remains for compaction and continuation.");
    if (size > (turn.llm.contextWindowTokens ?? Number.POSITIVE_INFINITY))
      throw new Error("The compaction request exceeds this model's context window.");
    turn.budget.recordStep();
    const lead = turn.llm;
    const result = await stopAware(lead.complete(request), turn.request.signal);
    if (result === CANCELLED) throw new Error("Compaction cancelled.");
    if (result.type === "message") turn.delivered(request.messages);
    turn.budget.recordUsage(result.usage, weightsOf(lead));
    return result;
  };
  const native = turn.llm.compact;
  const nativeWeights = weightsOf(turn.llm);
  const result = await turn.request.compactContext({
    messages: turn.messages,
    tools: turn.tools,
    systemPrompt: turn.request.context.systemPrompt,
    trigger,
    complete,
    signal: turn.request.signal,
    native:
      native === undefined
        ? undefined
        : async (request) => {
            const reserve = turn.estimate() + 4_096;
            if (
              (turn.helpers?.availableTokens() ?? turn.budget.remaining().tokens) < reserve ||
              turn.budget.remaining().steps < 1
            )
              throw new Error("Not enough turn budget remains for native compaction.");
            turn.budget.recordStep();
            let result: Awaited<ReturnType<typeof native>>;
            try {
              result = await native({
                ...request,
                trustedInstructions:
                  turn.request.context.trustedInstructions ?? request.trustedInstructions,
                untrustedContext: JSON.stringify({
                  workingContext: request.trustedInstructions,
                  conversation: request.untrustedContext,
                }),
              });
            } catch (error) {
              // No refund for a native command whose outcome/cost was not delivered.
              turn.budget.recordUsage({ inputTokens: reserve, outputTokens: 0 }, nativeWeights);
              throw error;
            }
            turn.budget.recordUsage(
              result.usage ?? { inputTokens: reserve, outputTokens: 0 },
              nativeWeights,
            );
            if (result.usage !== null) turn.nativeUsage = addUsage(turn.nativeUsage, result.usage);
            else turn.usageIncomplete = true;
            return result;
          },
  });
  turn.lastCompactionStep = turn.budget.spent().steps;
  if (result.ok) {
    // A compaction has just replaced the conversation, so no cached prefix is lost by cutting
    // straight down to the kept frames.
    turn.messages.splice(0, turn.messages.length, ...pruneComputerImages(result.messages));
    for (const hook of turn.hooks) hook.compacted?.();
    turn.nativeContext = native !== undefined;
    turn.reportedInput = result.contextTokens;
    turn.inputEstimate =
      result.contextTokens === undefined
        ? 0
        : estimateContextTokens({
            systemPrompt: turn.request.context.systemPrompt,
            messages: turn.messages,
            tools: turn.tools,
          });
    if (turn.request.context.budgetTokens !== undefined)
      turn.emit({
        type: "context.usage",
        payload: {
          inputTokens: turn.estimate(),
          source: result.contextTokens === undefined ? "estimated" : "reported",
          budgetTokens: turn.request.context.budgetTokens,
          windowTokens: turn.llm.contextWindowTokens ?? null,
        },
      });
  }
  const verdict = turn.budget.check();
  if (!verdict.ok) return { ok: false, message: verdict.failure.message };
  return result;
}
