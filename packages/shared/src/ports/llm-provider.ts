/**
 * Model configuration and policy — **not** a cross-vendor abstraction.
 *
 * This interface exists so model id, reasoning effort, thinking display, retry and
 * refusal handling, and usage accounting live in one place. It is not an attempt to make
 * Claude swappable for another vendor; pretending otherwise would push vendor-specific
 * behaviour into callers that cannot handle it.
 *
 * A refusal is a first-class outcome. It gets its own branch of `LLMTurnResult` so a
 * caller cannot stumble into reading message content that is not there.
 *
 * Usage is accounted per *turn*, and a turn is a handle rather than a mode. One model
 * turn is several round trips — the model asks for a tool, gets an answer, asks again —
 * and the interesting number is what the whole turn cost. Expressing that as
 * `startTurn()` rather than a `resetUsage()` call means the totals cannot drift: there is
 * no reset to forget, and two turns in flight at once cannot corrupt each other.
 */

import type { Effort } from "../model-lines.ts";
import type { BilledWeights, TokenUsage } from "../usage.ts";

/**
 * What one call, or a turn's worth of calls, consumed.
 *
 * `inputTokens` is the whole prompt, cached or not; the two cache fields are parts of it, and
 * absent means none. A turn's budget is charged by what each part is billed at, so a provider
 * that can tell cached input apart must say so — see `@nap/shared/usage`, which owns the schema
 * this type is inferred from and is the only place usage should be built, added up or priced.
 * Re-exported so every port consumer keeps importing it from here.
 */
export type { BilledWeights, TokenUsage };

/**
 * One piece of a message.
 *
 * Prose alone would make a tool call unanswerable: the model's request to run something
 * and the answer it gets back both have to travel in the conversation, addressed to each
 * other by id.
 */
/**
 * The image formats a tool result may carry. A computer screenshot is always JPEG; an image file
 * the agent looks at on a task machine keeps the format it was saved in, and these four are the
 * ones the Messages API accepts.
 */
export const OBSERVATION_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;
export type ObservationImageType = (typeof OBSERVATION_IMAGE_TYPES)[number];

export type LLMObservationBlock =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: ObservationImageType; data: string };

export type LLMContentBlock =
  | LLMObservationBlock
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      toolCallId: string;
      content: string | LLMObservationBlock[];
      isError: boolean;
    };

export type LLMMessage = {
  role: "user" | "assistant";
  /** A bare string for plain prose; blocks when tool calls or their results are involved. */
  content: string | LLMContentBlock[];
  /**
   * The conversation up to and including this message is a prefix a later request will repeat
   * byte for byte, so a provider that caches by explicit marker should put one here.
   *
   * Set by the context engine, which is the only thing that knows which history is settled;
   * a provider with automatic prefix caching ignores it. On the message rather than beside the
   * list because the list is appended to and replaced wholesale by compaction, and an index
   * kept elsewhere would point at the wrong message after either.
   */
  cacheBreakpoint?: true;
};

export type LLMToolCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export type LLMToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments. */
  inputSchema: Record<string, unknown>;
};

export type LLMRequest = {
  /**
   * A short, tool-free request outside the agent's own loop: a compaction summary, or a session
   * title (docs/adr/0031). A title is asked for without thinking, which five words should not pay
   * for; a summary at the lowest effort, because the newest versions refuse thinking off.
   */
  purpose?: "compaction" | "title";
  maxOutputTokens?: number;
  systemPrompt: string;
  messages: LLMMessage[];
  /** Declared every call: a model that was not told about a tool never asks for one. */
  tools: LLMToolDefinition[];
  signal?: AbortSignal;
  /**
   * Summarized reasoning, delivered as the model produces it rather than when the call ends.
   *
   * A turn is bursts of tool calls separated by silences of ten and twenty seconds, and the
   * silence *is* the model thinking — so this is the only thing that can say what is happening
   * while it happens. Absent means nobody is watching, and a provider that is handed nothing
   * costs nothing extra.
   *
   * `| undefined` spelled out, for the reason `signal` above does: under
   * `exactOptionalPropertyTypes` an absent callback and one passed as undefined are different
   * types, and not watching is the ordinary case.
   */
  onThinkingDelta?: ((delta: string) => void) | undefined;
  /**
   * The answer's own prose, as the model writes it.
   *
   * Separate from the reasoning because the two are different things to a reader, and
   * separate from the assembled `text` below because that only exists once the call is over.
   * A caller taking this must not also print the assembled text: the same words would
   * arrive twice.
   *
   * Once any of it has been delivered, a provider does not retry that request itself: a retry
   * writes the answer again from its first word, and these words cannot be taken back. It returns
   * the failure instead, and the caller — which knows what was shown — asks for the rest.
   */
  onTextDelta?: ((delta: string) => void) | undefined;
  /**
   * The model has begun writing a tool call — before any of its arguments have arrived.
   *
   * A tool call's arguments stream as JSON, not as text, so a caller holding prose back to
   * coalesce it would otherwise hear nothing more until the call returns. A `write_file` can
   * spend tens of seconds there, with the sentence that introduced it unseen the whole time.
   */
  onToolCallStart?: (() => void) | undefined;
};

export type LLMTurnResult =
  | {
      type: "message";
      text: string;
      toolCalls: LLMToolCall[];
      usage: TokenUsage;
      truncated?: boolean;
    }
  | { type: "refusal"; usage: TokenUsage }
  | {
      type: "error";
      message: string;
      retryable: boolean;
      /**
       * The provider refused on billing grounds (a key over its spending limit, an account out of
       * credit). Never retryable, and no other model is worth trying: it would be billed to the
       * same key and refused the same way.
       */
      billing?: true;
      usage: TokenUsage;
    };

/**
 * Whose account pays for a turn.
 *
 * A deployment cannot fund every stranger who opens it, so a person may bring their own key
 * and have their turns billed to them instead. That makes the *credential* the second thing
 * that varies between one turn and the next, for exactly the reason the model is the first:
 * it is a property of who asked, not of how this process is configured.
 *
 * The platform travels with the key because the two are inseparable — the same string is a
 * valid credential at one vendor and a 401 at the other, and it is what decides both which
 * client is built and how the model id is spelled.
 */
export type ModelCredentials = {
  platform: "openrouter" | "anthropic";
  apiKey: string;
};

/**
 * What may vary between one turn and the next.
 *
 * The model is chosen per *turn* rather than per call because a turn is one conversation —
 * switching models between the tool call and its result would hand a second model a
 * transcript it never wrote. `startTurn` is already the boundary usage is accounted across,
 * which makes it the only seam this needs, and the credential varies at the same boundary for
 * the same reason: a turn is billed to one account from beginning to end.
 *
 * A provider still owns *policy*: which models it will accept, retries, refusal handling,
 * thinking and caching. What it no longer owns is the assumption that there is exactly one
 * model, or exactly one payer.
 */
export type LLMTurnOptions = {
  /** Absent means the provider's configured default, which is the normal case. */
  model?: string | undefined;
  /**
   * How hard the model thinks on this turn's own steps. Absent means the provider's configured
   * default. Summaries and titles ignore it: they are the provider's policy, not the person's.
   */
  effort?: Effort | undefined;
  /**
   * Absent means this deployment's own account — which is what a turn on the free models runs
   * on, and what every turn ran on before anyone could bring a key.
   */
  credentials?: ModelCredentials | undefined;
};

export interface LLMProvider {
  /** Opens a fresh usage scope. One per turn. */
  startTurn(options?: LLMTurnOptions): LLMTurn;
}

export type NativeCompaction = (request: {
  trustedInstructions: string;
  untrustedContext: string;
  signal?: AbortSignal | undefined;
}) => Promise<{
  provider: "claude" | "codex";
  sessionId: string;
  usage: TokenUsage | null;
  beforeTokens: number | null;
  afterTokens: number | null;
}>;

export interface LLMTurn {
  /**
   * Present only on a session-backed provider; never inferred from a model name.
   * That provider owns its durable replay cursor and must not resend compacted exchanges.
   * API providers always send the full messages list and must never expose this capability.
   */
  compact?: NativeCompaction;
  contextWindowTokens?: number;
  /**
   * What each kind of token this turn's model uses is billed at, relative to its uncached input:
   * the weights the turn budget charges this turn's usage by. Provider policy, like the window
   * above — the provider knows which model the turn resolved to, and nothing above it should
   * reason about model names to find out. Absent means `FALLBACK_BILLED_WEIGHTS`, which charges
   * at least as much as any known model.
   */
  billedWeights?: BilledWeights;

  complete(request: LLMRequest): Promise<LLMTurnResult>;
  /** Total complete() usage, including summaries. Native compact() reports usage separately. */
  usage(): TokenUsage;
}
