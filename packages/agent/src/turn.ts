import { estimateContextTokens } from "@nap/shared/compaction";
import { pruneComputerImages } from "@nap/shared/computer-context";
import { skillsDiscoveredPayload } from "@nap/shared/skills";

/**
 * Driving the model through one turn.
 *
 * A turn is not one request. The model asks for tools, reads what they returned, and asks
 * again; the loop here is what turns that exchange into a single unit of work with one
 * `turn.started` at the front and exactly one terminal event at the end.
 *
 * Three properties are worth more than the rest of this file.
 *
 * **A round trip's tool results go back together.** A single assistant message can carry
 * several tool calls, and answering them in separate user messages is accepted by the API
 * while quietly teaching the model to stop asking for tools in parallel. So the batch is
 * executed, then every result is appended in one user message — failures included, because
 * a tool call without its answering result is rejected outright.
 *
 * **The turn ends once.** Every branch below either emits `turn.completed` or emits
 * `turn.failed`, never both and never neither. Anything replaying a session sees an open
 * turn for exactly as long as the turn was open.
 *
 * **Nothing here is persisted, committed, or torn down.** Events leave through `onEvent`
 * without a `seq`; the commit sha in `turn.completed` comes from a caller-supplied hook.
 * The caller that owns those things is the runtime — see the ownership table in
 * `docs/architecture.md`.
 *
 * Where each part lives: the loop is here, measuring and compacting the context is in
 * `turn-context.ts`, and running a batch of tool calls is in `turn-tools.ts`.
 */

import type { SubagentProfile } from "@nap/shared/agent-plan";
import type { NapEvent, NapEventOf, ToolName, TurnFailureReason } from "@nap/shared/events";
import { modelSupportsImages } from "@nap/shared/model-capabilities";
import type { AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import type { LLMMessage, LLMTurn, TokenUsage } from "@nap/shared/ports/llm-provider";
import { addUsage, outputTokensFor } from "@nap/shared/usage";
import type { AgentServiceOptions } from "./agent-service.ts";
import { CANCELLED, pause, stopAware } from "./cancellation.ts";
import { DeltaStream } from "./delta-stream.ts";
import { DirectoryRules } from "./hooks/directory-rules.ts";
import type { TurnHook } from "./hooks/hook.ts";
import { PlanMode } from "./hooks/plan-mode.ts";
import { PlanTracking } from "./hooks/plan-tracking.ts";
import { Steering } from "./hooks/steering.ts";
import {
  TurnBudget,
  type TurnBudgetOptions,
  type TurnFailure,
  weightsOf,
} from "./safety/budget.ts";
import { appendText, SubagentPool } from "./subagents.ts";
import type { ToolDefinition } from "./tools/definitions.ts";
import type { ToolContext } from "./tools/execute.ts";
import { FileLedger } from "./tools/ledger.ts";
import { SkillSession } from "./tools/skill.ts";
import { modelFamily, toolNamesFor, toolsetFor } from "./tools/toolset.ts";
import { checkContext, compact } from "./turn-context.ts";
import { runTools } from "./turn-tools.ts";

type Payload<T extends NapEvent["type"]> = NapEventOf<T>["payload"];

/** How long to wait before asking a model the provider already gave up on once more. */
export const DEFAULT_RETRY_DELAY_MS = 20_000;

/** How many times one turn may answer a reply cut off at the output limit by asking for more. */
const MAX_TRUNCATION_RECOVERIES = 2;

/** How many times stop hooks may keep one turn going. Two, so no hook can keep it alive. */
const MAX_STOP_REFUSALS = 2;

/**
 * What the loop keeps spare for a steer before taking one: room for the steer itself, which has not
 * been read when the decision is made, and for any reminder a hook adds to that request. Generous
 * because the cost of guessing low is a message marked read that no model answered, and the cost
 * of guessing high is only that message waiting for the next turn.
 */
const STEER_ROOM_TOKENS = 2_048;

/**
 * One turn's state, so nothing about a turn lives on the service.
 *
 * Two turns can be in flight at once — the runtime serializes them per session, not per
 * process — and a loop keeping its message list or its budget on `this` of a shared
 * service would let them corrupt each other silently.
 *
 * Its public members are what `turn-context.ts` and `turn-tools.ts` read and change, on the turn
 * itself, never a copy; the rest stays private. Nothing else may hold a `Turn`
 * (`test/turn-holders.test.ts`).
 */
export class Turn {
  readonly request: AgentTurnRequest;
  readonly #options: AgentServiceOptions;
  /** Replaced by fallback after refusal or unavailability; every turn it has been is in `#turns`. */
  llm: LLMTurn;
  /** Every model conversation this turn opened — the lead's and a fallback's. */
  readonly #turns: LLMTurn[] = [];
  readonly budget: TurnBudget;
  readonly #now: () => string;
  readonly #clock: () => number;
  readonly #startedAt: number;
  readonly messages: LLMMessage[];
  #model: string | undefined;
  tools: ToolDefinition[];
  #offered: ReadonlySet<ToolName>;
  readonly #ledger = new FileLedger();
  readonly #skills: SkillSession;
  readonly hooks: TurnHook[];
  readonly helpers: SubagentPool | undefined;
  #retried = false;
  #fellBack = false;
  #truncations = 0;
  #stopRefusals = 0;
  #helpersAsked = false;
  lastCompactionStep = -3;
  reportedInput: number | undefined;
  inputEstimate = 0;
  nativeContext = false;
  nativeUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  usageIncomplete = false;
  /** Set when the batch that ended the turn was waiting on the person, as a proposal is. */
  awaiting: "plan_approval" | undefined;

  constructor(
    request: AgentTurnRequest,
    options: AgentServiceOptions,
    budget: TurnBudgetOptions,
    now: () => string,
    clock: () => number,
  ) {
    this.request = request;
    this.#options = options;
    this.#model = request.model;
    const prompts = request.context.subagentPrompts;
    const toolset = this.#toolsetOptions();
    this.tools = toolsetFor(toolset);
    this.#offered = toolNamesFor(toolset);
    this.llm = options.provider.startTurn({
      model: request.model,
      effort: request.effort,
      credentials: request.credentials,
    });
    this.#turns.push(this.llm);
    this.budget = new TurnBudget(budget);
    this.#now = now;
    this.#startedAt = clock();
    this.#clock = clock;
    this.messages = pruneComputerImages(request.context.messages, 0);
    this.#skills = new SkillSession(request.context.skills?.index);

    // A cheaper helper model is the deployment's to choose and the deployment's to pay for;
    // on a person's own key the turn's model is the only one known to be reachable.
    const deploymentPays = request.credentials === undefined;
    const helperModel = (profile: SubagentProfile) =>
      deploymentPays ? options.subagentModels?.[profile] : undefined;
    this.helpers =
      prompts === undefined || !this.#offered.has("run_subagent")
        ? undefined
        : new SubagentPool({
            provider: options.provider,
            modelFor: (profile) => helperModel(profile) ?? this.#model,
            // The deployment's own helper model runs at the deployment's effort; a helper on the
            // turn's model runs at the effort the person chose for the turn.
            effortFor: (profile) =>
              helperModel(profile) === undefined ? request.effort : undefined,
            credentials: request.credentials,
            prompts,
            rootRules: request.context.rootRules === true,
            budget: this.budget,
            request,
            emit: request.onEvent,
            now,
          });

    this.hooks = [
      new DirectoryRules({
        sandbox: request.sandbox,
        sandboxId: request.sandboxId,
        includeRoot: request.context.rootRules === true,
      }),
      ...(this.#offered.has("todo_write") ? [new PlanTracking()] : []),
      ...(request.mode === "plan" ? [new PlanMode()] : []),
      // Only with both halves: somewhere the steers come from, and the engine's word on how one
      // reads. A turn with neither hears nothing until it ends, and what was sent becomes the next.
      ...(request.steering !== undefined && request.context.renderSteer !== undefined
        ? [new Steering(request.steering, request.context.renderSteer)]
        : []),
      ...(options.hooks?.(request) ?? []),
    ];
  }

  async run(): Promise<void> {
    try {
      await this.#run();
    } finally {
      await this.helpers?.settle();
    }
  }

  async #run(): Promise<void> {
    this.emit({
      type: "turn.started",
      payload: { source: this.request.promptSource ?? "user" },
    });

    if (this.request.operation === "compact") {
      if (this.cancelled()) return this.fail("cancelled", "The turn was cancelled.");
      const result = await compact(this, "manual");
      if (!result.ok) return this.fail(this.cancelled() ? "cancelled" : "internal", result.message);
      return this.#complete();
    }

    // What the context build found, recorded only when it differs from the session's last record
    // (ADR-0029). Here rather than in the engine because every event after `turn.started` is the
    // agent's to write. Not on a compaction, which runs no tools; the next turn finds the same
    // difference and records it.
    const skills = this.request.context.skills;
    if (skills?.announce === true)
      this.emit({ type: "skills.discovered", payload: skillsDiscoveredPayload(skills.index) });

    for (;;) {
      if (this.cancelled()) return this.fail("cancelled", "The turn was cancelled.");

      // A safe point: the last batch is answered, in one message, and nothing is running. What the
      // person sent meanwhile goes after those results, in that message — so it never separates a
      // result from its call, and it lands after everything the cache already holds (ADR-0024).
      // Only on a step that is going to call the model: one about to fail on its budget or its
      // context takes nothing, and what waits becomes the next turn instead.
      for (const text of await this.#interjections(1)) appendText(this.messages, text);
      if (this.cancelled()) return this.fail("cancelled", "The turn was cancelled.");

      const contextFailure = await checkContext(this);
      if (this.cancelled()) return this.fail("cancelled", "The turn was cancelled.");
      if (contextFailure !== undefined) return this.fail("internal", contextFailure);
      const input = this.estimate();
      if (
        (this.request.context.budgetTokens !== undefined &&
          input > this.request.context.budgetTokens) ||
        (this.llm.contextWindowTokens !== undefined &&
          input + this.headroom() >= this.llm.contextWindowTokens)
      )
        return this.#failWith({
          reason: "budget_exceeded",
          budget: "context",
          message:
            "The context is full. Compaction could not make enough room while preserving your instructions.",
        });
      // The input priced as if none of it came from the cache: what the request costs when the
      // cache has expired, which is the case this check is for.
      if (
        this.request.context.budgetTokens !== undefined &&
        input > (this.helpers?.availableTokens() ?? this.budget.remaining().tokens)
      )
        return this.#failWith({
          reason: "budget_exceeded",
          budget: "tokens",
          message: "The remaining turn budget cannot cover the next model request.",
        });
      this.budget.recordStep();
      const stepBudget = this.budget.check();
      if (!stepBudget.ok) return this.#failWith(stepBudget.failure);

      // One per step, because a step is one stream. Both are ended the moment the call
      // returns and before any branch below can leave the loop, so the last thought of a turn
      // survives whichever way that turn ended — a refusal and an upstream failure are the two
      // cases where the reasoning is the only account of what happened.
      const schedule = this.#options.schedule;
      const thinking = new DeltaStream((text) => {
        if (!this.cancelled()) this.emit({ type: "agent.thinking", payload: { text } });
      }, schedule);

      // The answer's prose, on its own stream. `wrote` is what decides whether the assembled
      // text is emitted afterwards: a model or a route that sends no text deltas would
      // otherwise say nothing at all, and one that sends them would say everything twice.
      let wrote = false;
      // Every word of prose this step handed over, which is what the person has seen if the
      // step then fails: a re-ask continues from it rather than writing it a second time.
      let shown = "";
      const prose = new DeltaStream((text) => {
        if (this.cancelled()) return;
        wrote = true;
        this.emit({ type: "agent.message", payload: { text } });
      }, schedule);

      const reminders = this.hooks.flatMap(
        (hook) => hook.beforeModel?.(this.budget.spent().steps) ?? [],
      );
      if (reminders.length > 0)
        appendText(
          this.messages,
          reminders.map((text) => `<reminder>${text}</reminder>`).join("\n"),
        );

      // The helper pool owns outstanding promises. Include reminders in this estimate and
      // bound the parent's output too, so a concurrent request cannot spend those promises.
      const maxOutputTokens =
        this.helpers === undefined
          ? undefined
          : outputTokensFor(this.helpers.availableTokens() - this.estimate(), weightsOf(this.llm));
      if (maxOutputTokens !== undefined && maxOutputTokens < 1)
        return this.#failWith({
          reason: "budget_exceeded",
          budget: "tokens",
          message: "The unpromised turn budget cannot cover the next model request.",
        });

      // The provider receives the signal too, but a proxy or upstream stream can take a while
      // to honour it. Racing here ends our turn immediately, preventing further tool calls or
      // streamed output while the transport tears itself down in the background.
      //
      // Each channel flushes the other before it speaks, and a tool call starting flushes both,
      // so what reaches the log is in the order the model wrote it: two buffers flushing on
      // their own thresholds would otherwise let a long reply overtake the short thought before
      // it. The call is then over however it ended — returned, cancelled, thrown — and its
      // streams with it: closed, or on a cancelled turn abandoned, so no window is left armed
      // to write into a turn that has already ended.
      const messages = [...this.messages];
      // Held so the usage is charged at the weights of the model that produced it, whatever
      // `llm` is by the time it is recorded.
      const lead = this.llm;
      const completed = await stopAware(
        lead.complete({
          systemPrompt: this.request.context.systemPrompt,
          messages,
          tools: this.tools,
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          onThinkingDelta: (delta) => {
            prose.flush();
            thinking.push(delta);
          },
          onTextDelta: (delta) => {
            thinking.flush();
            shown += delta;
            prose.push(delta);
          },
          onToolCallStart: () => {
            thinking.flush();
            prose.flush();
          },
          ...(this.request.signal === undefined ? {} : { signal: this.request.signal }),
        }),
        this.request.signal,
      ).finally(() => {
        for (const stream of [thinking, prose])
          if (this.cancelled()) stream.abandon();
          else stream.close();
      });

      if (completed === CANCELLED || this.cancelled()) {
        return this.fail("cancelled", "The turn was cancelled.");
      }
      const result = completed;
      this.budget.recordUsage(result.usage, weightsOf(lead));
      this.reportedInput = result.usage.inputTokens > 0 ? result.usage.inputTokens : undefined;
      this.inputEstimate = estimateContextTokens({
        systemPrompt: this.request.context.systemPrompt,
        messages: this.messages,
        tools: this.tools,
      });
      if (this.request.context.budgetTokens !== undefined)
        this.emit({
          type: "context.usage",
          payload: {
            inputTokens: this.reportedInput ?? this.inputEstimate,
            source: this.reportedInput === undefined ? "estimated" : "reported",
            budgetTokens: this.request.context.budgetTokens,
            windowTokens: this.llm.contextWindowTokens ?? null,
          },
        });

      if (result.type === "refusal") {
        if (this.#fallBack("declined")) {
          this.#resumeAfter(shown);
          continue;
        }
        return this.fail("refusal", "The model declined to answer this request.");
      }
      if (result.type === "error") {
        // Its own reason, never `internal`, and ahead of the wait and the fallback so neither runs
        // even if a provider calls the refusal retryable: the fallback model is billed to the
        // same key and would be refused the same way.
        if (result.billing === true) return this.fail("billing_refused", result.message);
        // `retryable` here means the provider *already* retried and the model was still not
        // there — a throttle or an overload, which is a different sentence to the user than
        // something in this system going wrong. The provider's waits are seconds, sized for a
        // dropped connection; a throttled minute needs one longer wait, once.
        if (result.retryable && !this.#retried) {
          this.#retried = true;
          this.#notice("The model is busy. Trying again shortly.");
          const waited = await pause(
            this.#options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
            this.request.signal,
          );
          if (!waited) return this.fail("cancelled", "The turn was cancelled.");
          this.#resumeAfter(shown);
          continue;
        }
        // Still not there after every retry: the model is unavailable, and the turn can go on
        // elsewhere under the refusal fallback's rules. Never on a failure that is not
        // `retryable` — a rejected key or a malformed request fails the same way on any model,
        // and moving would tell the person their model was the problem.
        if (result.retryable && this.#fallBack("unavailable")) {
          this.#resumeAfter(shown);
          continue;
        }
        return this.fail(result.retryable ? "model_unavailable" : "internal", result.message);
      }

      this.delivered(messages);

      const tokenBudget = this.budget.check();
      if (!tokenBudget.ok) return this.#failWith(tokenBudget.failure);

      // Only when the prose did not already arrive in pieces. The assembled text is the same
      // words the deltas carried, so emitting it as well would print the answer twice.
      if (!wrote && result.text !== "") {
        this.emit({ type: "agent.message", payload: { text: result.text } });
      }

      if (result.toolCalls.length === 0) {
        // A reply cut off at the output limit is not an answer. Asking for the rest costs one
        // step; ending the turn there leaves a half-written file or a sentence that stops.
        if (result.truncated === true && this.#truncations < MAX_TRUNCATION_RECOVERIES) {
          this.#truncations += 1;
          this.#continueWith(
            result.text,
            "Your reply was cut off at the output limit. Continue from where it stopped. If you were writing a large file, write it in smaller pieces.",
          );
          continue;
        }
        // The model is finished with what it was asked; somebody may have asked for more since.
        // Answered with the turn's next step rather than left for a turn behind this one, which
        // would begin by rebuilding the context this one already holds.
        // Two steps, as an objection needs: one to read it and one for whatever it asks for. The
        // reply goes into the conversation ahead of the steer, so it is counted in the room too.
        const reply: LLMMessage = {
          role: "assistant",
          content: result.text === "" ? "(no reply)" : result.text,
        };
        const steered = await this.#interjections(2, [reply]);
        if (this.cancelled()) return this.fail("cancelled", "The turn was cancelled.");
        if (steered.length > 0) {
          this.messages.push(reply);
          this.messages.push({
            role: "user",
            content: steered.map((text) => ({ type: "text", text })),
          });
          continue;
        }
        const objection = await this.#objection();
        if (objection !== undefined) {
          this.#continueWith(result.text, objection);
          continue;
        }
        return await this.#complete();
      }

      const disposition = await runTools(this, result.text, result.toolCalls);
      if (disposition === "fatal") return;
      if (disposition === "cancelled") return this.fail("cancelled", "The turn was cancelled.");
      if (disposition === "ended") return await this.#complete();
    }
  }

  /**
   * Why the turn should not end yet, from the first stop hook that has a reason — or nothing.
   * Bounded per turn, so a hook can delay the end but never prevent it.
   */
  async #objection(): Promise<string | undefined> {
    if (this.#stopRefusals >= MAX_STOP_REFUSALS || this.budget.remaining().steps < 2) return;
    const pending = this.#helpersAsked ? [] : (this.helpers?.uncollected() ?? []);
    if (pending.length > 0) this.#helpersAsked = true;
    const reason =
      pending.length > 0
        ? `Helpers ${pending.join(", ")} are still working. Collect their reports with read_subagent before you finish; anything not collected is stopped when the turn ends.`
        : await this.#firstStopReason();
    if (reason !== undefined) this.#stopRefusals += 1;
    return reason;
  }

  /**
   * The person's words since the model last heard from them, from every hook that has any.
   *
   * Asked only with room left to answer them: `steps` model calls, and a next request — carrying
   * `before`, whatever goes into the conversation ahead of the steer — that fits the turn's tokens
   * and the context's ceilings with a steer's worth to spare. Taking a steer marks
   * it read for good, so one taken by a turn that then failed on its budget would be a message
   * nobody ever answered — and would have turned a turn that was finishing into a failed one. Left
   * untaken, it becomes the next turn when this one ends, with a budget of its own.
   */
  async #interjections(steps: number, before: readonly LLMMessage[] = []): Promise<string[]> {
    if (this.cancelled() || !this.#roomToAnswer(steps, before)) return [];
    const said: string[] = [];
    for (const hook of this.hooks) said.push(...((await hook.interject?.()) ?? []));
    return said;
  }

  /**
   * Whether the next model request would pass the failures at the top of a step with `before` and
   * a steer added. The same limits, estimated the same way, so the two do not disagree about what
   * "room" means; the margin stands in for the steer, whose size is not known until it has been
   * taken. It does not model compaction, which the top of a step may use to make room: where only
   * compacting would fit the steer, this declines, and the steer waits for a later step or for the
   * next turn rather than being taken on the hope that compaction succeeds.
   */
  #roomToAnswer(steps: number, before: readonly LLMMessage[]): boolean {
    if (this.budget.remaining().steps < steps) return false;
    const input = this.estimate(before) + STEER_ROOM_TOKENS;
    const ceiling = this.request.context.budgetTokens;
    const contextWindow = this.llm.contextWindowTokens;
    if (contextWindow !== undefined && input + this.headroom() >= contextWindow) return false;
    return (
      ceiling === undefined ||
      (input <= ceiling &&
        input <= (this.helpers?.availableTokens() ?? this.budget.remaining().tokens))
    );
  }

  async #firstStopReason(): Promise<string | undefined> {
    for (const hook of this.hooks) {
      const reason = await hook.beforeStop?.();
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  /** Puts the model's reply in the conversation and answers it, so the loop can go round again. */
  #continueWith(reply: string, answer: string): void {
    // An assistant message may not be empty, and one that ended without a word still happened.
    this.messages.push({ role: "assistant", content: reply === "" ? "(no reply)" : reply });
    this.messages.push({ role: "user", content: `<reminder>${answer}</reminder>` });
  }

  /**
   * Before a step is asked again, puts the prose its failed attempt already showed into the
   * conversation and asks for only the rest.
   *
   * Those words are in the log for good — the person has read them, and the next turn's context
   * is rebuilt from the log — so a re-ask from the start would write the opening a second time.
   * The same shape as a reply cut off at the output limit, because it is the same situation:
   * the model began an answer and something other than the model ended it. Nothing shown means
   * nothing to continue, and the request goes again exactly as it was.
   */
  #resumeAfter(shown: string): void {
    if (shown === "") return;
    this.#continueWith(
      shown,
      "Your reply stopped partway before it was finished. The text above is what was already shown. Continue from exactly where it stopped, without repeating any of it.",
    );
  }

  /**
   * Moves the turn to the fallback model after a refusal, or after its model stayed unavailable
   * through every retry — at most once per turn whichever the reason, and only on the
   * deployment's account. Says so in the platform's voice: the person should know which model
   * wrote what follows.
   */
  #fallBack(why: "declined" | "unavailable"): boolean {
    const fallback = this.#options.fallbackModel;
    if (
      this.#fellBack ||
      fallback === undefined ||
      fallback === this.request.model ||
      this.request.credentials !== undefined ||
      (!modelSupportsImages(fallback) &&
        this.messages.some(
          (message) =>
            Array.isArray(message.content) &&
            message.content.some(
              (block) =>
                block.type === "image" ||
                (block.type === "tool_result" &&
                  Array.isArray(block.content) &&
                  block.content.some((observation) => observation.type === "image")),
            ),
        ))
    )
      return false;
    this.#fellBack = true;
    this.#model = fallback;
    this.llm = this.#options.provider.startTurn({ model: fallback });
    this.#turns.push(this.llm);
    const toolset = this.#toolsetOptions();
    this.tools = toolsetFor(toolset);
    this.#offered = toolNamesFor(toolset);
    this.#notice(
      why === "declined"
        ? `The selected model declined this request, so ${fallback} is continuing it.`
        : `The selected model is not responding, so ${fallback} is continuing it.`,
    );
    return true;
  }

  #notice(text: string): void {
    this.emit({ type: "system.notice", payload: { level: "info", text } });
  }

  /** The next request's input, with `appended` added after the conversation as it stands. */
  estimate(appended: readonly LLMMessage[] = []): number {
    const estimate = estimateContextTokens({
      systemPrompt: this.request.context.systemPrompt,
      messages: appended.length === 0 ? this.messages : [...this.messages, ...appended],
      tools: this.tools,
    });
    const calibrated = (this.reportedInput ?? 0) + estimate - this.inputEstimate;
    return this.nativeContext && this.reportedInput !== undefined
      ? Math.max(0, calibrated)
      : Math.max(estimate, calibrated);
  }

  delivered(messages: readonly LLMMessage[]): void {
    this.request.computer?.delivered?.(
      messages.flatMap((message) =>
        typeof message.content === "string"
          ? []
          : message.content.flatMap((block) =>
              block.type === "tool_result" &&
              Array.isArray(block.content) &&
              block.content.some((child) => child.type === "image")
                ? [block.toolCallId]
                : [],
            ),
      ),
    );
  }

  headroom(): number {
    return Math.min(
      8_192,
      Math.floor(
        Math.min(
          this.request.context.budgetTokens ?? Number.POSITIVE_INFINITY,
          this.llm.contextWindowTokens ?? Number.POSITIVE_INFINITY,
        ) / 5,
      ),
    );
  }

  async #complete(): Promise<void> {
    // Helpers nobody collected stop here, before the commit, so nothing they do lands after it.
    await this.helpers?.settle();
    // Awaited before the event rather than after, so a turn is never reported done while
    // the work it did is still uncommitted. A turn that ended on a proposal was not meant to
    // change anything, and its commit is the caller's to skip as well as this one's (ADR-0025).
    const finalized =
      this.awaiting === undefined ? await this.request.finalize?.() : { commitSha: null };
    const helpers = this.helpers?.usage() ?? { inputTokens: 0, outputTokens: 0 };
    const usage = addUsage(addUsage(this.#modelUsage(), this.nativeUsage), helpers);

    this.emit({
      type: "turn.completed",
      payload: {
        ...(this.usageIncomplete || this.helpers?.usageIncomplete()
          ? { usageIncomplete: true as const }
          : {}),
        usage,
        durationMs: this.#clock() - this.#startedAt,
        commitSha: finalized?.commitSha ?? null,
        ...(finalized?.diff ? { diff: finalized.diff } : {}),
        ...(this.awaiting === undefined ? {} : { awaiting: this.awaiting }),
      },
    });
  }

  /** Every model this turn ran on, since a fallback is billed as well as the model it replaced. */
  #modelUsage(): TokenUsage {
    return this.#turns.reduce<TokenUsage>((sum, turn) => addUsage(sum, turn.usage()), {
      inputTokens: 0,
      outputTokens: 0,
    });
  }

  cancelled(): boolean {
    return this.request.signal?.aborted === true;
  }

  /** A budget failure goes through `#failWith`, which makes it say which limit it hit. */
  fail(reason: Exclude<TurnFailureReason, "budget_exceeded">, message: string): Promise<void> {
    return this.#failWith({ reason, message });
  }

  async #failWith(failure: TurnFailure): Promise<void> {
    await this.helpers?.settle();
    this.emit({ type: "turn.failed", payload: failure });
  }

  toolContext(): ToolContext {
    return {
      sessionId: this.request.sessionId,
      turnId: this.request.turnId,
      sandboxId: this.request.sandboxId,
      sandbox: this.request.sandbox,
      testMode: this.request.promptSource === "test",
      machine: this.request.machine,
      planning: this.request.mode === "plan",
      offered: this.#offered,
      ledger: this.#ledger,
      skills: this.#skills,
      subagents: this.helpers,
      computer: modelSupportsImages(this.#model) ? this.request.computer : undefined,
      signal: this.request.signal,
      emit: this.request.onEvent,
      now: this.#now,
    };
  }

  #toolsetOptions() {
    return {
      promptSource: this.request.promptSource ?? "user",
      family: modelFamily(this.#model),
      computer: this.request.computer !== undefined && modelSupportsImages(this.#model),
      viewImage: this.request.machine === "task" && modelSupportsImages(this.#model),
      subagents: this.request.context.subagentPrompts !== undefined,
      mode: this.request.mode,
    };
  }

  /**
   * Written as a generic over the discriminated union so `type` and `payload` stay
   * correlated — the pair is the whole contract.
   */
  emit<T extends NapEvent["type"]>(event: { type: T; payload: Payload<T> }): void {
    this.request.onEvent({
      ...event,
      sessionId: this.request.sessionId,
      turnId: this.request.turnId,
      createdAt: this.#now(),
    } as PendingEvent);
  }
}
