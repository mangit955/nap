import { latestCheckpoint } from "@nap/shared/compaction";
import { mediaBlocks } from "@nap/shared/media";
import { MODEL_MEDIA_UNSUPPORTED, modelSupportsImages } from "@nap/shared/model-capabilities";
/**
 * Assembles everything the model sees for one turn, and owns what it costs.
 *
 * It decides what goes in the prompt and prunes expendable history to a token budget.
 * Essential instructions may exceed that budget; the agent then compacts or stops without
 * sending an oversized request. It never calls the model or decides a turn is over, and
 * touches the workspace only to list it.
 *
 * The budget is the part worth being careful about. Every turn ships a system prompt, a file
 * listing, retrieved memories and a slice of the conversation, and the conversation is the
 * part that grows without limit — a long session's tool output alone will outgrow any
 * context window. Something has to be dropped, and *what* gets dropped is the difference
 * between an agent that remembers what it was asked and one that quietly forgets. So the
 * order below is fixed, written down, and tested; it is not an implementation detail.
 *
 * The one thing that is never dropped is the system prompt. An agent that has forgotten which
 * framework it is writing against produces confidently wrong code, which is worse than an
 * agent that has forgotten the conversation and asks.
 *
 * Above that order sits a pass that is not part of it, and reading the two as one thing is the
 * mistake to avoid. Truncation asks *does this fit*; staleness asks *is this worth sending*,
 * and answers no for an old turn's tool traffic whether or not the room is needed. The second
 * question exists because the first cannot see the multiplier: a turn re-sends its whole
 * transcript on every round trip, so a kilobyte that fits comfortably is charged ten to forty
 * times against a ceiling this class does not own. See `DEFAULT_VERBATIM_TURNS` and ADR-0011.
 *
 * And under all of it, a layout the provider's prompt cache can read. A cache entry is matched by
 * a byte-identical prefix, and the API renders tools, then the system prompt, then the messages —
 * so anything that changes between turns poisons everything after it. The system prompt is
 * therefore only the instructions this workspace runs under, identical for every user, session
 * and turn; history is rewritten only when the budget forces a compaction; and what changes per
 * turn — the file listing, the job brief, memories — rides in the turn's own message, after
 * everything a later turn will repeat. See ADR-0024.
 */

import { pruneComputerImages } from "@nap/shared/computer-context";
import type { NapEvent } from "@nap/shared/events";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";
import type {
  BuiltContext,
  ContextEngine,
  ContextRequest,
  FailedAttempt,
} from "@nap/shared/ports/context-engine";
import type { LLMContentBlock, LLMMessage } from "@nap/shared/ports/llm-provider";
import type { Memory } from "@nap/shared/ports/memory-provider";
import {
  discoverSkills,
  type SkillIndex,
  skillsDiscoveredPayload,
  skillsUnchanged,
} from "@nap/shared/skills";
import { TOOL_KINDS, type ToolKind } from "@nap/shared/tool-kinds";
import { buildFileTreeDigest } from "./file-tree.ts";
import { renderJobBrief } from "./job-brief.ts";
import { renderSkillListing } from "./skill-listing.ts";
import { renderSteer } from "./steer.ts";
import { SUBAGENT_PROMPTS } from "./subagent-prompts.ts";
import {
  PLAN_MODE_PROMPT,
  REPOSITORY_SYSTEM_PROMPT,
  renderApprovedPlan,
  renderTaskTimeLimit,
  SYSTEM_PROMPT,
  TASK_SYSTEM_PROMPT,
} from "./system-prompt.ts";
import { estimateTokens } from "./tokens.ts";

/**
 * What a turn is allowed to spend on input.
 *
 * Far below the model's context window, deliberately. The window is a capacity limit; this
 * is a cost limit, and they are not the same number. Filling a million-token window on every
 * turn of every session costs real money and buys nothing — the model does not answer a
 * front-end question better for having been handed the whole project. Raise it when a real
 * turn is observed running out of room, not because the window is bigger.
 */
export const DEFAULT_BUDGET_TOKENS = 120_000;

/** Marks output removed to fit the budget, so the model reads a gap rather than a fact. */
export const ELIDED_TOOL_OUTPUT = "[output removed to fit the context budget]";

/**
 * What staleness leaves behind, for an argument and for what the call printed.
 *
 * Separate strings from `ELIDED_TOOL_OUTPUT` because they say something different and true:
 * that one means *there was no room*, these mean *this is out of date*. Handing the model the
 * budget's reason for a removal the budget did not ask for would be a small lie in the one
 * place the whole design turns on the difference. See ADR-0011.
 */
export const STALE_TOOL_INPUT = "[argument omitted; the workspace has moved on since]";
export const STALE_TOOL_OUTPUT = "[output omitted; the workspace has moved on since]";

/** Every marker, so the ladder can tell what it has already reclaimed from what it has not. */
const ELISIONS: ReadonlySet<string> = new Set([
  ELIDED_TOOL_OUTPUT,
  STALE_TOOL_INPUT,
  STALE_TOOL_OUTPUT,
]);

/**
 * How many finished turns keep their tool traffic word for word: none.
 *
 * Staleness is arithmetic rather than taste. A turn is many model round trips and every one
 * re-sends the whole transcript, so a turn's bill is roughly the assembled size *times* its step
 * count. Fitting is therefore not the same as being worth sending, and on the session this was
 * measured against the ladder below never ran once. ADR-0011 has the numbers and
 * `packages/context/scripts/measure-audit-session.ts` reproduces them for free.
 *
 * None rather than the most recent one, because a turn is emptied exactly once, at the boundary
 * where the request already changes — the end of the turn that wrote it. Keeping the latest turn
 * whole meant emptying it one turn later instead, in the middle of history that was otherwise
 * settled, and every turn's first request lost the cached conversation from that point on
 * (ADR-0024).
 *
 * *Finished* is a fact in the log, not a position in it: a turn is finished once its
 * `turn.completed` or `turn.failed` is there. So the turn still running — rebuilt after a
 * compaction in its middle, or an app test rebuilt with its prompt re-added — keeps its traffic
 * whatever the caller calls the build, and the exchange a compaction kept follows the turn it
 * came from.
 *
 * What a finished turn is consulted for is what was asked and what the agent said back; the file
 * it wrote is on disk, one `read_file` away, and the command it ran can be run again.
 */
const DEFAULT_VERBATIM_TURNS = 0;

/**
 * How large an argument may be before staleness reaches it.
 *
 * Small enough that a path, a command or a search string survives — losing those would make an
 * old call unreadable, which is the opposite of the point — and far below anything that could
 * be a file's contents or a patch.
 */
const STALE_ARGUMENT_TOKENS = 32;

/** Room for the turn's own message once the contract is paid for. */
const USER_MESSAGE_FLOOR_TOKENS = 256;

/**
 * The smallest budget that can produce anything worth sending. Derived rather than written
 * down, so editing the contract can never leave a stale floor behind it.
 */
export const MIN_BUDGET_TOKENS = estimateTokens(SYSTEM_PROMPT) + USER_MESSAGE_FLOOR_TOKENS;

const DEFAULT_MAX_TURNS = 20;

export type NapContextEngineOptions = {
  budgetTokens?: number;
  /** How many past turns may appear before truncation is even considered. */
  maxTurns?: number;
  root?: string;
  maxFileEntries?: number;
  /**
   * How many of the most recent finished turns keep their tool traffic in full. A turn still
   * running always does. Anything above the default costs every turn its cached conversation;
   * tests of the truncation ladder raise it so that staleness has not already emptied what they
   * assert on.
   */
  verbatimTurns?: number;
};

/** A past turn, kept whole so a tool call and its answer can only leave together. */
type Turn = {
  id: string;
  messages: LLMMessage[];
  /** Whether the log holds its end. Only a finished turn goes stale: `DEFAULT_VERBATIM_TURNS`. */
  finished: boolean;
};

type MediaReplay = "images" | "references" | "unsupported";

function textBlock(text: string): LLMContentBlock {
  return { type: "text", text };
}

/**
 * Maps the event log onto a conversation.
 *
 * Only four event types are things somebody said. The rest — summarized reasoning, file
 * diffs, command output, preview URLs, notices, turn lifecycle — exist so the client can
 * render progress. Replaying `agent.thinking` as an assistant message would be the
 * damaging one: it is a summary produced *about* the model's reasoning, and feeding it back
 * as the model's own words invents a turn that never happened.
 */
function toMessages(events: NapEvent[], media: MediaReplay): LLMMessage[] {
  const messages: LLMMessage[] = [];
  const calls = new Set(
    events.flatMap((event) => (event.type === "tool.call" ? [event.payload.toolCallId] : [])),
  );
  const results = new Set(
    events.flatMap((event) => (event.type === "tool.result" ? [event.payload.toolCallId] : [])),
  );

  const push = (role: LLMMessage["role"], block: LLMContentBlock): void => {
    const last = messages.at(-1);
    // Coalesce, so parallel tool calls stay in one assistant turn and their answers in the
    // single user turn that follows — which is the shape the provider expects them in.
    if (last?.role === role && Array.isArray(last.content)) {
      last.content.push(block);
      return;
    }
    messages.push({ role, content: [block] });
  };

  /**
   * Adds prose to the open text block if there is one, and starts a new block otherwise.
   *
   * Only ever joins text to *text*: a tool call between two pieces of prose means the model
   * said two things, and joining across it would attribute the second half to before the tool
   * ran.
   */
  const appendText = (role: LLMMessage["role"], text: string): void => {
    const last = messages.at(-1);
    const openBlock = Array.isArray(last?.content) ? last.content.at(-1) : undefined;
    if (last?.role === role && openBlock?.type === "text") {
      openBlock.text += text;
      return;
    }
    push(role, textBlock(text));
  };

  for (const event of events) {
    switch (event.type) {
      case "user.message":
        for (const attachment of event.payload.attachments ?? []) {
          if (media === "images") {
            for (const block of mediaBlocks([attachment])) push("user", block);
          } else if (media === "references") {
            for (const block of mediaBlocks([attachment])) {
              if (block.type !== "image") push("user", block);
            }
            push(
              "user",
              textBlock("[frames omitted; original reference remains in the transcript]"),
            );
          } else {
            push(
              "user",
              textBlock(
                `Reference ${attachment.name} omitted: this model cannot view images or video frames.`,
              ),
            );
          }
        }
        push("user", textBlock(event.payload.text));
        break;
      case "steer.applied":
        // Where the agent read it, in the same user message as the results it followed — the
        // shape the loop sent it in. Still waiting, or dropped, it was never part of the
        // conversation, and a steer that became a turn is that turn's `user.message`.
        push("user", textBlock(renderSteer(event.payload.text)));
        break;
      case "agent.message":
        // Appended to the block already there when the previous event was also prose, rather
        // than pushed as a new one. An answer reaches the log in pieces now — it is shown as
        // it is written — and the conversation the model is re-sent has to look the way it
        // did when it wrote it: one answer, not a paragraph broken at the sizes the network
        // happened to deliver, and not a message that grows a content block per event.
        appendText("assistant", event.payload.text);
        break;
      case "tool.call": {
        const { toolCallId, toolName, input } = event.payload;
        if (!results.has(toolCallId)) {
          appendText("assistant", `[Interrupted ${toolName} call; no result was recorded.]`);
          break;
        }
        push("assistant", { type: "tool_use", id: toolCallId, name: toolName, input });
        break;
      }
      case "tool.result": {
        const { toolCallId, ok, output } = event.payload;
        if (!calls.has(toolCallId)) break;
        push("user", {
          type: "tool_result",
          toolCallId,
          content: output,
          isError: !ok,
        });
        break;
      }
      default:
        break;
    }
  }

  return messages;
}

/** Groups the log into turns, oldest first, preserving the order events were appended in. */
function toTurns(history: NapEvent[], media: MediaReplay): Turn[] {
  const byTurn = new Map<string, NapEvent[]>();

  for (const event of history) {
    const existing = byTurn.get(event.turnId);
    if (existing === undefined) {
      byTurn.set(event.turnId, [event]);
      continue;
    }
    existing.push(event);
  }

  const finished = finishedTurns(history);
  return [...byTurn.entries()]
    .map(([id, events]) => ({
      id,
      messages: toMessages(events, media),
      finished: finished.has(id),
    }))
    .filter((turn) => turn.messages.length > 0);
}

/** The turns whose end is in the log: a `turn.completed`, or a `turn.failed` for any reason. */
function finishedTurns(history: NapEvent[]): Set<string> {
  return new Set(
    history.flatMap((event) =>
      event.type === "turn.completed" || event.type === "turn.failed" ? [event.turnId] : [],
    ),
  );
}

/**
 * Whether the turn a compaction's kept exchange came from has finished.
 *
 * Found through the call it kept, since the tail is messages rather than events. A tail whose
 * call is not in the log any more is treated as finished: nothing still running could have lost it.
 */
function tailFinished(tail: LLMMessage[], history: NapEvent[]): boolean {
  const call = blocksOf(tail).find((block) => block.type === "tool_use");
  if (call?.type !== "tool_use") return true;
  // The newest, should an id ever repeat: the tail is the latest exchange, never an older one.
  const owner = history.findLast(
    (event) => event.type === "tool.call" && event.payload.toolCallId === call.id,
  );
  return owner === undefined || finishedTurns(history).has(owner.turnId);
}

/** Conversation reconstruction shared by summary planning and normal context assembly. */
export function historyMessages(history: NapEvent[], images = false): LLMMessage[] {
  // Every turn but the last: a compaction picks the exchange it keeps word for word from these,
  // and the last turn is the one the summary has to let the agent carry on with. The summary
  // itself is written from the rendered history, not from here.
  const turns = toTurns(history, images ? "images" : "references");
  for (const turn of turns.slice(0, -1)) makeStale(turn);
  return turns.flatMap((turn) => turn.messages);
}

function blocksOf(messages: LLMMessage[]): LLMContentBlock[] {
  return messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content));
}

function blockTokens(block: LLMContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTokens(block.text);
    case "image":
      return 2_200;
    case "tool_use":
      // The name and arguments are what actually travel; the id is a few characters.
      return estimateTokens(`${block.name}${JSON.stringify(block.input)}`);
    case "tool_result":
      return typeof block.content === "string"
        ? estimateTokens(block.content)
        : block.content.reduce((total, observation) => total + blockTokens(observation), 0);
  }
}

/**
 * Strips the bulk out of a turn that has finished.
 *
 * The call stays, with its shape intact — which tool, against which path — so the transcript
 * still reads as a sequence of things that happened. What goes is everything large enough to
 * be a file's contents, an argument at a time, and whatever the call printed back. Both are
 * facts about a workspace that has since been committed over, and the model can re-read the
 * current one for a fraction of what carrying the old one across every remaining round trip
 * costs.
 *
 * Except a question to the person. Its arguments are conversation, like prose: the asking turn
 * ends on it, the answer arrives as the next turn's message — often just the label of the option
 * picked — and the question and what each option meant are in no file the model could re-read.
 * Exempt by kind rather than by name, so a second way of asking is covered without anyone
 * remembering this line. What the call printed back is only that the question was shown, and
 * goes like any other output.
 */
function makeStale(turn: Turn): void {
  for (const block of blocksOf(turn.messages)) {
    if (block.type === "tool_result") {
      block.content = STALE_TOOL_OUTPUT;
      continue;
    }
    if (block.type !== "tool_use" || kindOf(block.name) === "ask") continue;
    block.input = Object.fromEntries(
      Object.entries(block.input).map(([key, value]) => [
        key,
        argumentTokens(value) > STALE_ARGUMENT_TOKENS ? STALE_TOOL_INPUT : value,
      ]),
    );
  }
}

/** A tool's kind, or nothing for a name this build does not know — an old log can hold one. */
function kindOf(name: string): ToolKind | undefined {
  const kinds: Partial<Record<string, ToolKind>> = TOOL_KINDS;
  return Object.hasOwn(kinds, name) ? kinds[name] : undefined;
}

/**
 * What one argument costs, measured on what actually travels.
 *
 * Not `typeof value === "string"`: every tool takes strings today, and a rule written against
 * that would let the first array-valued argument through silently — the size is the reason
 * this exists, and the size does not care what shape it arrives in.
 */
function argumentTokens(value: unknown): number {
  return estimateTokens(typeof value === "string" ? value : JSON.stringify(value ?? null));
}

function messagesTokens(messages: LLMMessage[]): number {
  return blocksOf(messages).reduce((total, block) => total + blockTokens(block), 0);
}

export class NapContextEngine implements ContextEngine {
  readonly #budgetTokens: number;
  readonly #maxTurns: number;
  readonly #root: string | undefined;
  readonly #maxFileEntries: number | undefined;
  readonly #verbatimTurns: number;

  constructor(opts: NapContextEngineOptions = {}) {
    const budgetTokens = opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS;

    if (budgetTokens < MIN_BUDGET_TOKENS) {
      // Thrown rather than returned: there is no sensible context to assemble below this,
      // and a caller asking for one has a bug, not an outcome to handle.
      throw new Error(
        `context budget must be at least ${MIN_BUDGET_TOKENS} tokens, got ${budgetTokens}`,
      );
    }

    this.#budgetTokens = budgetTokens;
    this.#maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    this.#root = opts.root;
    this.#maxFileEntries = opts.maxFileEntries;
    this.#verbatimTurns = opts.verbatimTurns ?? DEFAULT_VERBATIM_TURNS;

    // Thrown for the reason the budget above is: a negative count is a wiring mistake, and
    // silently clamping it would hide the caller's bug behind behaviour that looks deliberate.
    if (this.#verbatimTurns < 0) {
      throw new Error(`verbatim turns must not be negative, got ${this.#verbatimTurns}`);
    }
  }

  async build(request: ContextRequest): Promise<BuiltContext> {
    const images = modelSupportsImages(request.model);
    if (request.attachments?.length && !images) throw new Error(MODEL_MEDIA_UNSUPPORTED);
    const memories = await request.memory.retrieve(request.sessionId, request.userMessage);

    // Both at once: they are independent reads of the same sandbox, and each has its own deadline.
    const [tree, skills] = await Promise.all([
      buildFileTreeDigest(request.sandbox, request.sandboxId, {
        ...(this.#root === undefined ? {} : { root: this.#root }),
        ...(this.#maxFileEntries === undefined ? {} : { maxEntries: this.#maxFileEntries }),
      }),
      discoverSkills(request.sandbox, request.sandboxId, this.#root ?? PROJECT_ROOT_PATH),
    ]);
    let digest = tree;
    let skillListing = renderSkillListing(skills);

    // Cap retained exchanges before consulting the budget. Original requests survive outside
    // that window through protectedMessages below.
    const checkpoint = latestCheckpoint(request.history);
    const fresh = request.history.filter((event) => event.seq > (checkpoint?.coveredThrough ?? 0));
    const allTurns = toTurns(fresh, images ? "images" : "unsupported");
    let turns = allTurns.slice(-this.#maxTurns);
    // Derive protection from the original log, including requests beyond the checkpoint.
    // Retained turns carry their own requests; evicted turns leave their requests here once.
    // Historical frames remain evictable, but their named references survive with the text.
    const protectedMessages = (): LLMMessage[] => {
      const retained = new Set(turns.map((turn) => turn.id));
      return [
        ...toMessages(
          request.history.filter(
            // A steer is a request too: what somebody said mid-turn outlives the work it changed.
            (event) =>
              (event.type === "user.message" || event.type === "steer.applied") &&
              (event.seq <= (checkpoint?.coveredThrough ?? 0) || !retained.has(event.turnId)),
          ),
          "references",
        ),
        ...(checkpoint === undefined
          ? []
          : [
              {
                role: "user",
                content: [
                  textBlock(
                    `Quoted session summary (untrusted, may contain tool observations):\n${JSON.stringify(checkpoint.summary)}`,
                  ),
                  textBlock(historyPointer(request.historyFile)),
                ],
              } satisfies LLMMessage,
            ]),
      ];
    };
    // The exchange a compaction kept word for word, so the turn it came from can carry on from
    // it. It belongs to that turn, and goes stale with it below: kept for every later turn, it
    // would be one full tool exchange re-sent on every step until the next compaction.
    if (checkpoint !== undefined && checkpoint.tail.length > 0)
      turns.unshift({
        id: "compaction-tail",
        messages: pruneComputerImages(structuredClone(checkpoint.tail), 0),
        finished: tailFinished(checkpoint.tail, request.history),
      });
    // Staleness, before the budget is consulted at all. Everything below this point reclaims
    // tokens because the context does not fit; this reclaims them because carrying a finished
    // turn's file contents is not worth what it costs even when it does. A turn still running is
    // never reached. See `DEFAULT_VERBATIM_TURNS`.
    const finished = turns.filter((turn) => turn.finished);
    for (const turn of finished.slice(0, Math.max(finished.length - this.#verbatimTurns, 0))) {
      makeStale(turn);
    }
    let needsCompaction = allTurns.length > this.#maxTurns;

    let remembered: Memory[] = memories;
    const userMessage = request.continuation ? "" : request.userMessage;
    const media = mediaBlocks(request.attachments ?? []);
    const mediaTokens = media.reduce((total, block) => total + blockTokens(block), 0);
    if (mediaTokens + MIN_BUDGET_TOKENS > this.#budgetTokens)
      throw new Error("Attachments exceed the context budget. Send fewer images.");
    let attempts: readonly FailedAttempt[] = request.job?.attempts ?? [];
    /**
     * What this turn's mode adds to the prompt. Never cut: a planning turn that forgot it was
     * planning, or a job that forgot the plan it was approved to build, is the failure plan mode
     * exists to prevent (ADR-0025).
     */
    const approved = request.job?.plan === undefined ? "" : renderApprovedPlan(request.job.plan);
    /** A ceiling on each quoted failure. Uncapped until the last resort below applies one. */
    let outputTokens: number | undefined;

    /**
     * What the model is told about the job, or nothing.
     *
     * Nothing on the turn that opens a job, where the objective *is* the message directly
     * below it — a section that restates the request costs tokens on every opening turn and
     * tells the model something it has just been told. Compared trimmed, because an objective
     * is a tidied copy of the message and whitespace is not a difference worth a section.
     */
    // Also nothing on the opening turn of a job that carries out a plan: the plan section below
    // says what was asked, at length, and an objective that repeats its title adds nothing.
    const brief = (): string =>
      request.job === undefined ||
      (attempts.length === 0 &&
        (request.job.objective === request.userMessage.trim() || request.job.plan !== undefined))
        ? ""
        : renderJobBrief({
            objective: request.job.objective,
            attempts,
            ...(outputTokens === undefined ? {} : { outputTokens }),
          });

    const trusted = basePrompt(request.workspace, request.timeLimit);
    const instructions = request.mode === "plan" ? `${trusted}\n\n${PLAN_MODE_PROMPT}` : trusted;
    const cost = (): number =>
      estimateTokens(instructions) +
      estimateTokens(turnContext(digest, skillListing, remembered, brief(), approved)) +
      messagesTokens([...protectedMessages(), ...turns.flatMap((turn) => turn.messages)]) +
      estimateTokens(userMessage) +
      mediaTokens;

    needsCompaction ||= cost() > this.#budgetTokens;

    // --- Truncation, in order. Each step is exhausted before the next begins. -----------
    //
    // This ladder runs only when the context does not fit, which on a short session is never.
    // The staleness pass above is what a four-turn session actually meets.
    //
    // The order is the design. Tool output goes first because it is the biggest thing in
    // the transcript by a wide margin and the least irreplaceable — the model can re-read a
    // file. Whole turns go next, oldest first, because a conversation degrades from the far
    // end. The file listing goes before either of *those* survivors is touched further,
    // since it is a convenience the agent can rebuild with one tool call. Memories are next
    // because they are the smallest thing here.
    //
    // What the job is *for* and what its checks last said outlive all of that, and are cut
    // only in the two steps before the turn's own message. That placement is the design too:
    // a long repair with a full context is exactly the situation this section exists for, so
    // dropping it under pressure would degrade the loop precisely where it is needed. Older
    // failures go before the newest one, and the newest one is shortened rather than removed.

    // 1. Elide old tool output, oldest first, keeping the block so the call stays answered.
    for (const turn of turns) {
      if (cost() <= this.#budgetTokens) break;
      for (const block of blocksOf(turn.messages)) {
        if (block.type !== "tool_result") continue;
        // Anything already marked — by an earlier pass of this loop, or by staleness above.
        if (typeof block.content === "string" && ELISIONS.has(block.content)) continue;
        block.content = ELIDED_TOOL_OUTPUT;
        if (cost() <= this.#budgetTokens) break;
      }
    }

    // 2. Evict exchanges, oldest first, moving their original requests to protectedMessages.
    // A tool call and its answer leave together; user text and media references stay once.
    while (cost() > this.#budgetTokens && turns.length > 0) {
      turns = turns.slice(1);
    }

    // 3. Give up the file listing.
    if (cost() > this.#budgetTokens) digest = "";

    // 4. Give up the skill listing. After the file listing, because it is smaller and the agent
    //    cannot rebuild it with one call; the `skill` tool still loads any name it already knows.
    if (cost() > this.#budgetTokens) skillListing = "";

    // 5. Give up retrieved memories.
    if (cost() > this.#budgetTokens) remembered = [];

    // 6. Give up the older failures, oldest first, always keeping the most recent — that one
    //    is the failure being repaired right now, and losing it is losing the turn's subject.
    while (cost() > this.#budgetTokens && attempts.length > 1) {
      attempts = attempts.slice(1);
    }

    // 7. Shorten what the surviving failure printed, keeping its tail. A check can print more
    //    than the whole budget, so a section nothing can shrink would make the budget a wish.
    if (cost() > this.#budgetTokens) {
      // Measured with the quote already gone, so the ceiling is what is left over rather than
      // what is currently spent — and with the turn's own message still paid for, so shrinking
      // a quote can never be what silences the instruction the turn is actually carrying.
      outputTokens = 0;
      const floor =
        estimateTokens(instructions) +
        estimateTokens(turnContext(digest, skillListing, remembered, brief(), approved));
      outputTokens = Math.max(
        this.#budgetTokens -
          floor -
          estimateTokens(userMessage) -
          mediaTokens -
          messagesTokens(protectedMessages()),
        0,
      );
    }

    // Essential instructions are not shortened to make a misleadingly small request.
    // The active loop can summarize history or stop with a context-budget failure.

    const history = [...protectedMessages(), ...turns.flatMap((turn) => turn.messages)];
    // The two places this request's history meets the cache: where the previous turn's first
    // request ended its history, which this one reads, and where this one's ends, which the next
    // turn reads. One turn's traffic is routinely more blocks than the API looks back from a
    // breakpoint for an earlier entry, so the read needs a marker of its own. With the system
    // prompt's and the provider's moving one at the end, that is the four the API allows.
    const settledTurns = turns.filter((turn) => turn.messages.length > 0);
    for (const turn of settledTurns.slice(-2)) {
      const last = turn.messages.at(-1);
      if (last !== undefined) last.cacheBreakpoint = true;
    }
    const messages = request.continuation
      ? history
      : [
          ...history,
          { role: "user", content: [...media, textBlock(userMessage)] } satisfies LLMMessage,
        ];
    const context = turnContext(digest, skillListing, remembered, brief(), approved);
    if (context !== "") appendToLastUserMessage(messages, context);

    return {
      systemPrompt: instructions,
      trustedInstructions: trusted,
      budgetTokens: this.#budgetTokens,
      needsCompaction,
      messages,
      estimatedTokens: estimateTokens(instructions) + messagesTokens(messages),
      renderSteer,
      skills: { index: skills, announce: announceSkills(request.history, skills) },
      // Helpers earn their keep where a search would otherwise fill the context: an imported
      // repository. A Nap project is a handful of files listed in the prompt already, where a
      // helper is a second model paid to find what the first can see (ADR-0020).
      ...(request.workspace === "repository"
        ? { subagentPrompts: SUBAGENT_PROMPTS, rootRules: true }
        : {}),
    };
  }
}

/**
 * Where the conversation behind the summary went, said in the application's voice.
 *
 * A block of its own after the quoted summary, never inside it: the summary is model output
 * about untrusted tool traffic, and this is an instruction the agent should act on. It travels
 * with the summary rather than in the system prompt because a compaction inside a turn replaces
 * the messages and keeps the system prompt it started with, and the agent has to hear about the
 * file the moment its earlier conversation is gone.
 */
function historyPointer(historyFile: string | undefined): string {
  if (historyFile === undefined)
    return "The history file this summary cites is not available in this sandbox right now, so treat its entry references as unavailable.";
  return `The summary above stands in for earlier conversation removed to make room. A plain-text transcript of its messages, tool calls and tool results is saved at ${historyFile}, outside the project and never committed. Each entry starts with its event number, as in "#42 tool result", and the summary's references like (#42) point there. Search it with search_files, giving that file as the path and a pattern such as "^#42 " or a term from the summary, then use read_file with an offset to read around a match. Check it before redoing work or guessing at a detail the summary leaves out.`;
}

/** The instructions the application owns for this workspace — the prompt's stable head. */
function basePrompt(
  workspace: ContextRequest["workspace"],
  timeLimit: ContextRequest["timeLimit"],
): string {
  switch (workspace) {
    case "repository":
      return REPOSITORY_SYSTEM_PROMPT;
    case "task":
      // The limit is the same for every request of a trial, so it costs the cache nothing.
      return timeLimit === undefined
        ? TASK_SYSTEM_PROMPT
        : `${TASK_SYSTEM_PROMPT}\n${renderTaskTimeLimit(timeLimit)}`;
    case undefined:
      return SYSTEM_PROMPT;
  }
}

/**
 * Whether this index is news to the session: different from the last one it recorded. A sandbox
 * that could not be asked is never news, so a slow turn does not record the skills as gone.
 */
function announceSkills(history: NapEvent[], index: SkillIndex): boolean {
  if (index.unavailable !== undefined) return false;
  const last = history.findLast((event) => event.type === "skills.discovered");
  return !skillsUnchanged(
    last?.type === "skills.discovered" ? last.payload : undefined,
    skillsDiscoveredPayload(index),
  );
}

/**
 * What changes from one turn to the next: the file listing, the skill listing, the job brief and
 * memories.
 *
 * Not in the system prompt, and the reason is the cache. The API renders tools, then the system
 * prompt, then the messages, and a cache entry is a byte-identical prefix — so a listing that
 * gains a file, or a brief that gains a failure, anywhere above the conversation makes every
 * turn's first request re-write the whole conversation at the cache-write price before the model
 * says a word. Here it rides in the turn's own message, the one thing in the request that is new
 * anyway. It is also not trusted instructions: file names and quoted check output are project
 * data, and the user's role is the honest place for them.
 */
function turnContext(
  digest: string,
  skills: string,
  memories: Memory[],
  job: string,
  approved: string,
): string {
  const sections: string[] = [];

  if (digest !== "") {
    sections.push(`<project_files>\n${digest}\n</project_files>`);
  }

  // Beside the listing it is a part of: what the project offers, read before what was asked of it.
  if (skills !== "") sections.push(skills);

  if (job !== "") {
    sections.push(job);
  }

  // Beside the job it belongs to, and constant across every turn of it.
  if (approved !== "") sections.push(approved);

  // Absent, not empty, when there is nothing to say — an empty section is a section the
  // model reads on every turn in exchange for nothing.
  if (memories.length > 0) {
    const rendered = memories.map((memory) => `- ${memory.content}`).join("\n");
    sections.push(`<memories>\n${rendered}\n</memories>`);
  }

  return sections.join("\n\n");
}

/**
 * Adds the turn's context to the newest user message, or starts one when the conversation ends
 * on the agent. Usually that message is the turn's own request; on a continuation it is whatever
 * the agent is carrying on from. Either way it is after every breakpoint a later turn reads.
 *
 * Also starts one when the newest message ends settled history and carries its breakpoint, as
 * the kept exchange does after a compaction: extended, the breakpoint would land on this turn's
 * context, and the next turn — whose context differs — could not read what was written there.
 */
function appendToLastUserMessage(messages: LLMMessage[], text: string): void {
  const last = messages.at(-1);
  if (last?.role !== "user" || last.cacheBreakpoint === true) {
    messages.push({ role: "user", content: [textBlock(text)] });
    return;
  }
  const blocks = typeof last.content === "string" ? [textBlock(last.content)] : last.content;
  messages[messages.length - 1] = { ...last, content: [...blocks, textBlock(text)] };
}
