import Anthropic from "@anthropic-ai/sdk";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import type { AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import { beforeEach, describe, expect, it } from "vitest";
import { NapAgentService } from "./agent-service.ts";
import { ClaudeProvider, MAX_ATTEMPTS } from "./claude-provider.ts";

/**
 * A provider's billing refusal, end to end through the real SDK: each answer below is an HTTP
 * response with the status and body the provider sends, so the SDK builds its own error from it
 * and nothing here hand-makes one. What is asserted is what the person and the bill see: the
 * reason the turn failed for, and how many requests went out on which model.
 */

/** OpenRouter's error envelope, as its API documents and sends it. */
function openRouterError(status: number, message: string, metadata?: object) {
  return { status, body: { error: { code: status, message, ...(metadata ? { metadata } : {}) } } };
}

/** As run 48222762578 hit it: OpenRouter sends a key over its limit as a 403. */
const KEY_LIMIT = openRouterError(
  403,
  "Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/19f7 " +
    "$5.01 of $5.00 used; resets 2027-01-01T00:00:00.000Z. Limit: Per-API key limit.",
);
const NO_CREDIT = openRouterError(
  402,
  "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
);
const UNAFFORDABLE = openRouterError(
  402,
  "This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 1204.",
);
/**
 * A 402 in no wording the text list knows. The status alone is the refusal: OpenRouter's 402 means
 * the account cannot pay, whatever sentence comes with it.
 */
const BARE_PAYMENT_REQUIRED = openRouterError(402, "Payment Required");
/** Anthropic's own wording, on a person's Anthropic key: a 400, not a 402. */
const ANTHROPIC_NO_CREDIT = {
  status: 400,
  body: {
    type: "error",
    error: {
      type: "invalid_request_error",
      message:
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    },
  },
};
/** A 403 that has nothing to do with money: OpenRouter's moderation flag. */
const MODERATED = openRouterError(
  403,
  'anthropic/claude-opus-5 requires moderation on OpenRouter. Your input was flagged for "violence".',
  { reasons: ["violence"], flagged_input: "...", provider_name: "Anthropic" },
);
const OUTAGE = openRouterError(503, "No instances available for this model right now.");

/** A whole successful answer, streamed the way the Messages API streams one. */
function answered(text: string): Response {
  const frames = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
  const body = frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A refusal reported inside a stream that opened with a 200, as OpenRouter reports an upstream
 * failure: the SDK's error then has no status at all, and `api_error` is a type the retry policy
 * takes for a passing fault. On the old classification this is the path that retried, waited and
 * moved to the fallback model, all on the same empty key.
 */
function refusedMidStream(message: string): Response {
  const frame = { type: "error", error: { type: "api_error", message } };
  return new Response(`event: error\ndata: ${JSON.stringify(frame)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

type Answer = { status: number; body: object } | { midStream: string } | "answered";

/** A provider endpoint that answers each request in turn, and records which model each named. */
function endpoint(answers: Answer[]) {
  const models: string[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const sent = JSON.parse(String(init?.body)) as { model: string };
    models.push(sent.model);
    const answer = answers[models.length - 1];
    if (answer === undefined) throw new Error(`no answer scripted for request ${models.length}`);
    if (answer === "answered") return answered("Done.");
    if ("midStream" in answer) return refusedMidStream(answer.midStream);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  // The SDK's own retries off: the provider's are the ones under test, and they count requests.
  const client = new Anthropic({ apiKey: "test", fetch, maxRetries: 0 });
  return { client, models };
}

describe("a provider's billing refusal", () => {
  let events: PendingEvent[];
  let manager: InMemorySandboxManager;
  let sandboxId: string;

  beforeEach(async () => {
    events = [];
    manager = new InMemorySandboxManager();
    const created = await manager.create("project");
    if (!created.ok) throw new Error(created.error.message);
    sandboxId = created.value.id;
  });

  /** A turn on Opus, with a fallback configured, so a fallback that should not happen could. */
  async function runTurn(answers: Answer[]) {
    const { client, models } = endpoint(answers);
    const agent = new NapAgentService({
      provider: new ClaudeProvider({ client, sleep: () => Promise.resolve() }),
      fallbackModel: "openai/gpt-5.6-luna",
      retryDelayMs: 0,
    });
    const request: AgentTurnRequest = {
      sessionId: "2a3f8a24-6c1b-4e0e-9b6f-3a5c0a1d9e77",
      turnId: "7c9b1a52-8d3e-4f21-a0c4-1b2d3e4f5a6b",
      sandboxId,
      sandbox: manager,
      model: "anthropic/claude-opus-5",
      context: {
        systemPrompt: "You edit a React app.",
        messages: [{ role: "user", content: "Make it better." }],
        estimatedTokens: 10,
      },
      onEvent: (event) => events.push(event),
    };
    await agent.runTurn(request);
    return { models };
  }

  const failed = () =>
    events.filter((event) => event.type === "turn.failed").map((event) => event.payload);
  const notices = () =>
    events.filter((event) => event.type === "system.notice").map((event) => event.payload);

  it.each([
    ["OpenRouter's key limit (403)", KEY_LIMIT],
    ["OpenRouter's empty account (402)", NO_CREDIT],
    ["OpenRouter's reservation it cannot cover (402)", UNAFFORDABLE],
    ["a 402 in words no list knows", BARE_PAYMENT_REQUIRED],
    ["Anthropic's empty account (400)", ANTHROPIC_NO_CREDIT],
  ])(
    "ends the turn on %s at the first request, with no retry and no fallback",
    async (_, refusal) => {
      const { models } = await runTurn([refusal, "answered", "answered"]);

      expect(models).toEqual(["anthropic/claude-opus-5"]);
      expect(failed()).toEqual([
        expect.objectContaining({
          reason: "billing_refused",
          message: (refusal.body as { error: { message: string } }).error.message,
        }),
      ]);
      // Not even the "model is busy" notice: nothing here is busy.
      expect(notices()).toEqual([]);
    },
  );

  it("ends the turn on a key limit reported inside the stream, which has no status", async () => {
    const message = KEY_LIMIT.body.error.message;
    // Refused on every request, as an empty key is: the old path spent them all and then the
    // fallback's, and this one sends one.
    const refusals: Answer[] = Array.from({ length: 3 * MAX_ATTEMPTS }, () => ({
      midStream: message,
    }));
    const { models } = await runTurn(refusals);

    expect(models).toEqual(["anthropic/claude-opus-5"]);
    expect(failed()).toEqual([expect.objectContaining({ reason: "billing_refused", message })]);
    expect(notices()).toEqual([]);
  });

  it("leaves a genuine outage to wait once and then fall back, as before", async () => {
    const outages: Answer[] = Array.from({ length: 2 * MAX_ATTEMPTS }, () => OUTAGE);
    const { models } = await runTurn([...outages, "answered"]);

    expect(models).toEqual([
      ...outages.map(() => "anthropic/claude-opus-5"),
      "openai/gpt-5.6-luna",
    ]);
    expect(failed()).toEqual([]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  it("does not take a 403 that is not about money for one", async () => {
    const { models } = await runTurn([MODERATED, "answered"]);

    expect(models).toEqual(["anthropic/claude-opus-5"]);
    expect(failed()).toEqual([expect.objectContaining({ reason: "internal" })]);
  });
});
