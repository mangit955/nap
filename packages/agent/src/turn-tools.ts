/**
 * Running one assistant message's tool calls and answering them. Each function takes the `Turn`
 * itself, whose conversation it appends to in place.
 */

import { pruneComputerImagesInBatches } from "@nap/shared/computer-context";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import type { LLMContentBlock, LLMToolCall } from "@nap/shared/ports/llm-provider";
import { runsConcurrently } from "./tools/definitions.ts";
import { executeTool, type ToolContext, type ToolOutcome } from "./tools/execute.ts";
import type { Turn } from "./turn.ts";

/**
 * Executes a batch of tool calls and appends both halves of the exchange.
 *
 * Consecutive calls that change nothing run at once; anything that writes, runs a command or
 * talks to the person runs alone, in the order the model asked. A concurrent group's events
 * are held and written in call order once the group is done, so the log reads exactly as if
 * the calls had run one after another — every `tool.call` directly followed by its own
 * output and result — and nothing replaying a session has to untangle two calls at once.
 *
 * Returns why an incomplete batch stopped. The results collected so far are
 * deliberately not sent: the conversation is being abandoned, and a user message
 * answering only some of an assistant message's tool calls is a request the API rejects.
 */
export async function runTools(
  turn: Turn,
  text: string,
  calls: readonly LLMToolCall[],
): Promise<"continue" | "cancelled" | "fatal" | "ended"> {
  const outcomes: ToolOutcome[] = [];

  for (const group of batches(calls)) {
    if (turn.cancelled()) return "cancelled";

    if (group.length === 1) {
      const [call] = group;
      if (call === undefined) continue;
      outcomes.push(await runOne(turn, call, turn.toolContext()));
    } else {
      const held = group.map(() => [] as PendingEvent[]);
      const settled = await Promise.all(
        group.map((call, index) =>
          runOne(turn, call, {
            ...turn.toolContext(),
            emit: (event) => held[index]?.push(event as PendingEvent),
          }),
        ),
      );
      for (const events of held) for (const event of events) turn.request.onEvent(event);
      outcomes.push(...settled);
    }

    if (outcomes.some((outcome) => outcome.stop === "computer_unsettled")) {
      await turn.fail(
        turn.cancelled() ? "cancelled" : "sandbox_unavailable",
        "Computer input recovery is pending.",
      );
      return "fatal";
    }
  }

  const results: LLMContentBlock[] = calls.map((call, index) => {
    const outcome = outcomes[index] ?? { ok: false, output: "The call did not run." };
    return {
      type: "tool_result",
      toolCallId: call.id,
      content: outcome.content ?? outcome.output,
      // A failed tool is a result the model reads and works around, never a dropped block.
      isError: !outcome.ok,
    };
  });

  const assistant: LLMContentBlock[] = calls.map((call) => ({
    type: "tool_use",
    id: call.id,
    name: call.name,
    input: call.input,
  }));
  if (text !== "") assistant.unshift({ type: "text", text });

  turn.messages.push({ role: "assistant", content: assistant });
  // Every result in one message: see the note at the top of `turn.ts`.
  turn.messages.push({ role: "user", content: results });
  // In batches, not one frame per round: each frame turned to text costs a re-write of the
  // whole turn's cached conversation (see COMPUTER_IMAGES_HIGH_WATER).
  turn.messages.splice(0, turn.messages.length, ...pruneComputerImagesInBatches(turn.messages));

  turn.awaiting = outcomes.find((outcome) => outcome.ok && outcome.awaits !== undefined)?.awaits;
  return outcomes.some((outcome) => outcome.endsTurn === true) ? "ended" : "continue";
}

/** One call, then every hook's say on what the model is told about it. */
async function runOne(turn: Turn, call: LLMToolCall, ctx: ToolContext): Promise<ToolOutcome> {
  let outcome = await executeTool(call, ctx);
  for (const hook of turn.hooks) {
    if (hook.afterTool === undefined) continue;
    const amended = await hook.afterTool(call, outcome);
    // A hook adds words. It may not turn a failure into a success or the reverse, and it may
    // not touch the images, which earn a verdict only by reaching the model unaltered.
    outcome = { ...outcome, output: amended.output };
  }
  return outcome;
}

/**
 * Splits a batch into runs that may execute together: consecutive calls that change nothing
 * form one group, and every other call is a group of its own.
 */
function batches(calls: readonly LLMToolCall[]): LLMToolCall[][] {
  const groups: LLMToolCall[][] = [];
  for (const call of calls) {
    const last = groups.at(-1);
    const concurrent = runsConcurrently(call.name, call.input);
    if (
      concurrent &&
      last !== undefined &&
      runsConcurrently(last[0]?.name ?? "", last[0]?.input ?? {})
    )
      last.push(call);
    else groups.push([call]);
  }
  return groups;
}
