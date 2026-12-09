import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type HarborAgentResult,
  isProviderRefusal,
  napRun,
  readAgentRun,
} from "./harbor-agents.ts";
import type { TaskTurnResult } from "./task-turn.ts";

function trialDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "harbor-trial-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent", name), body);
  }
  return dir;
}

const lines = (...events: unknown[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

/** What Harbor's own adapters put in `result.json`'s `agent_result` (`AgentContext`). */
const harborUsage: HarborAgentResult = {
  n_input_tokens: 120_000,
  n_cache_tokens: 90_000,
  n_output_tokens: 4_000,
  cost_usd: 0.42,
};

const nap: TaskTurnResult = {
  status: "completed",
  failure: null,
  model: "openai/gpt-6-luna",
  requests: 9,
  steps: 8,
  usage: { inputTokens: 100, outputTokens: 5 },
  durationMs: 60_000,
  workdir: "/app",
};

/** OpenRouter's refusal once the benchmark key's monthly limit ran out, as run 48222762578 hit it. */
const KEY_LIMIT =
  "Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/19f7 " +
  "$5.01 of $5.00 used; resets 2027-01-01T00:00:00.000Z. Limit: Per-API key limit.";

describe("isProviderRefusal", () => {
  it.each([
    KEY_LIMIT,
    "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
    "This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens",
    "Your credit balance is too low to access the Anthropic API.",
    "You have no credits remaining",
  ])("knows a billing refusal: %s", (text) => {
    expect(isProviderRefusal(text)).toBe(true);
  });

  it.each([
    "Rate limit exceeded: free-models-per-min",
    "stream disconnected",
    "The turn was cancelled.",
    "",
    null,
  ])("leaves anything else to the agent: %s", (text) => {
    expect(isProviderRefusal(text)).toBe(false);
  });
});

describe("napRun", () => {
  it("claims done exactly when the turn completed", () => {
    expect(napRun(nap)).toMatchObject({ agent: "nap", claimedDone: true, stop: null, steps: 8 });
    const failed = { ...nap, status: "failed" as const };
    expect(
      napRun({ ...failed, failure: { reason: "budget_exceeded", message: "" } }),
    ).toMatchObject({ claimedDone: false, stop: "step_budget" });
    expect(
      napRun({ ...failed, failure: { reason: "model_unavailable", message: "" } }),
    ).toMatchObject({ claimedDone: false, stop: "model_unavailable" });
    expect(napRun({ ...failed, failure: { reason: "internal", message: "" } }).stop).toBeNull();
  });

  it("files a provider's billing refusal as a cut-off, whichever reason Nap gave it", () => {
    const failed = { ...nap, status: "failed" as const };
    for (const reason of ["internal", "model_unavailable"])
      expect(napRun({ ...failed, failure: { reason, message: KEY_LIMIT } })).toMatchObject({
        claimedDone: false,
        stop: "provider_cutoff",
        failure: KEY_LIMIT,
      });
    expect(napRun(nap).failure).toBeNull();
  });

  it("tells a full context, the agent's own failure, from a cap the harness set", () => {
    const failed = { ...nap, status: "failed" as const };
    const ran = (budget: "steps" | "tokens" | "context") =>
      napRun({ ...failed, failure: { reason: "budget_exceeded", message: "", budget } }).stop;
    expect(ran("context")).toBe("context_full");
    expect(ran("steps")).toBe("step_budget");
    expect(ran("tokens")).toBe("step_budget");
  });
});

describe("readAgentRun for Nap", () => {
  it("reads nap-result.json, and nothing when it does not parse", () => {
    const dir = trialDir({ "nap-result.json": JSON.stringify(nap) });
    expect(readAgentRun("nap", "openai/gpt-6-luna", dir, harborUsage, null)).toEqual(napRun(nap));
    const broken = trialDir({ "nap-result.json": "{not json" });
    expect(readAgentRun("nap", "openai/gpt-6-luna", broken, harborUsage, null)).toBeNull();
  });
});

describe("readAgentRun for Codex", () => {
  const model = "openrouter/openai/gpt-6-luna";

  it("claims done when codex exec's one turn completed", () => {
    const dir = trialDir({
      "codex.txt": lines(
        { type: "thread.started", thread_id: "t" },
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "Done." } },
        { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      ),
    });
    expect(readAgentRun("codex", model, dir, harborUsage, null)).toEqual({
      agent: "codex",
      model: "openai/gpt-6-luna",
      claimedDone: true,
      stop: null,
      failure: null,
      usage: { inputTokens: 120_000, cacheReadTokens: 90_000, outputTokens: 4_000 },
      steps: null,
      requests: null,
      durationMs: null,
    });
  });

  it("does not claim done when the turn failed, errored or never ended", () => {
    const failed = trialDir({
      "codex.txt": lines(
        { type: "turn.started" },
        { type: "error", message: "stream disconnected" },
        { type: "turn.failed", error: { message: "429" } },
      ),
    });
    expect(readAgentRun("codex", model, failed, harborUsage, null)?.claimedDone).toBe(false);
    // Harbor's timeout kills codex mid-turn: no ending is written at all.
    const cut = trialDir({ "codex.txt": lines({ type: "turn.started" }) });
    expect(readAgentRun("codex", model, cut, harborUsage, null)?.claimedDone).toBe(false);
    // The last ending is the run's: a completed turn followed by a failed one did not hand back.
    const then = trialDir({
      "codex.txt": lines({ type: "turn.completed" }, { type: "turn.failed", error: {} }),
    });
    expect(readAgentRun("codex", model, then, harborUsage, null)?.claimedDone).toBe(false);
  });

  it("files a turn that failed on a billing refusal as a cut-off, with the refusal", () => {
    const dir = trialDir({
      "codex.txt": lines(
        { type: "turn.started" },
        { type: "error", message: KEY_LIMIT },
        { type: "turn.failed", error: { message: KEY_LIMIT } },
      ),
    });
    expect(readAgentRun("codex", model, dir, harborUsage, null)).toMatchObject({
      claimedDone: false,
      stop: "provider_cutoff",
      failure: KEY_LIMIT,
    });
    // Model text inside an item is never read: an agent message quoting a refusal is no cut-off.
    const quoted = trialDir({
      "codex.txt": lines(
        { type: "item.completed", item: { type: "agent_message", text: KEY_LIMIT } },
        { type: "turn.failed", error: { message: "stream disconnected" } },
      ),
    });
    expect(readAgentRun("codex", model, quoted, harborUsage, null)).toMatchObject({
      stop: null,
      failure: "stream disconnected",
    });
  });

  it("reads the refusal only from how the run ended, not from an error codex got past", () => {
    const recovered = trialDir({
      "codex.txt": lines(
        { type: "error", message: `Reconnecting... ${KEY_LIMIT}` },
        { type: "item.completed", item: { type: "command_execution" } },
      ),
    });
    expect(readAgentRun("codex", model, recovered, harborUsage, null)).toMatchObject({
      stop: null,
      failure: null,
    });
    const diedOnIt = trialDir({ "codex.txt": lines({ type: "error", message: KEY_LIMIT }) });
    expect(readAgentRun("codex", model, diedOnIt, harborUsage, null)?.stop).toBe("provider_cutoff");
  });

  it("takes the agent's wall time from Harbor's timing, as codex keeps none", () => {
    const dir = trialDir({ "codex.txt": lines({ type: "turn.completed" }) });
    expect(readAgentRun("codex", model, dir, harborUsage, 167_000)?.durationMs).toBe(167_000);
  });

  it("reads past lines that are not JSON, which codex's stderr is teed among", () => {
    const dir = trialDir({
      "codex.txt": `Reading prompt from stdin...\n${lines({ type: "turn.completed" })}`,
    });
    expect(readAgentRun("codex", model, dir, harborUsage, null)?.claimedDone).toBe(true);
  });

  it("is no run at all when codex left no log, so the report counts it as no result", () => {
    expect(readAgentRun("codex", model, trialDir({}), harborUsage, null)).toBeNull();
  });

  it("leaves usage unknown when Harbor recorded no tokens, rather than reading it as zero", () => {
    const dir = trialDir({ "codex.txt": lines({ type: "turn.completed" }) });
    expect(readAgentRun("codex", model, dir, null, null)?.usage).toBeNull();
    expect(
      readAgentRun("codex", model, dir, { ...harborUsage, n_input_tokens: null }, null)?.usage,
    ).toBeNull();
    // Claude Code's adapter writes zeros, not nothing, when no step carried usage: unpriced too.
    const zeros = { n_input_tokens: 0, n_cache_tokens: 0, n_output_tokens: 0 };
    expect(readAgentRun("codex", model, dir, zeros, null)?.usage).toBeNull();
  });

  it("takes cache writes from Harbor's trajectory, where its adapters keep them", () => {
    // `agent_result` has no field for them, so without this they would be priced as plain input.
    for (const [agent, log, key] of [
      ["codex", "codex.txt", "total_cache_write_input_tokens"],
      ["claude-code", "claude-code.txt", "total_cache_creation_input_tokens"],
    ] as const) {
      const dir = trialDir({
        [log]: lines({ type: "turn.completed" }, { type: "result", subtype: "success" }),
        "trajectory.json": JSON.stringify({ final_metrics: { extra: { [key]: 5_000 } } }),
      });
      expect(readAgentRun(agent, model, dir, harborUsage, null)?.usage).toEqual({
        inputTokens: 120_000,
        cacheReadTokens: 90_000,
        cacheWriteTokens: 5_000,
        outputTokens: 4_000,
      });
    }
    // More cached than the whole prompt cannot be right: the split is dropped, not the tokens.
    const odd = trialDir({
      "codex.txt": lines({ type: "turn.completed" }),
      "trajectory.json": JSON.stringify({
        final_metrics: { extra: { total_cache_write_input_tokens: 50_000 } },
      }),
    });
    expect(readAgentRun("codex", model, odd, harborUsage, null)?.usage).toEqual({
      inputTokens: 120_000,
      cacheReadTokens: 90_000,
      outputTokens: 4_000,
    });
  });
});

describe("readAgentRun for Claude Code", () => {
  const model = "openrouter/openai/gpt-6-luna";
  const result = (subtype: string, isError: boolean) => ({
    type: "result",
    subtype,
    is_error: isError,
    num_turns: 12,
    total_cost_usd: 9.99,
  });

  it("claims done when the session's result is a success", () => {
    const dir = trialDir({
      "claude-code.txt": lines({ type: "system", subtype: "init" }, result("success", false)),
    });
    expect(readAgentRun("claude-code", model, dir, harborUsage, null)).toMatchObject({
      agent: "claude-code",
      model: "openai/gpt-6-luna",
      claimedDone: true,
      stop: null,
      usage: { inputTokens: 120_000, cacheReadTokens: 90_000, outputTokens: 4_000 },
    });
  });

  it("does not claim done on an error result or a missing one", () => {
    const errored = trialDir({ "claude-code.txt": lines(result("error_during_execution", true)) });
    expect(readAgentRun("claude-code", model, errored, harborUsage, null)?.claimedDone).toBe(false);
    const apiError = trialDir({ "claude-code.txt": lines(result("success", true)) });
    expect(readAgentRun("claude-code", model, apiError, harborUsage, null)?.claimedDone).toBe(
      false,
    );
    const cut = trialDir({ "claude-code.txt": lines({ type: "system", subtype: "init" }) });
    expect(readAgentRun("claude-code", model, cut, harborUsage, null)?.claimedDone).toBe(false);
  });

  it("files an API error that is a billing refusal as a cut-off", () => {
    const refused = { ...result("success", true), result: `API Error: 403 ${KEY_LIMIT}` };
    const dir = trialDir({ "claude-code.txt": lines(refused) });
    expect(readAgentRun("claude-code", model, dir, harborUsage, null)).toMatchObject({
      claimedDone: false,
      stop: "provider_cutoff",
    });
    // A successful session's answer is the model's text, and never read.
    const answered = { ...result("success", false), result: KEY_LIMIT };
    const ok = trialDir({ "claude-code.txt": lines(answered) });
    expect(readAgentRun("claude-code", model, ok, harborUsage, null)).toMatchObject({
      claimedDone: true,
      stop: null,
      failure: null,
    });
  });

  it("files a turn limit as the step budget", () => {
    const dir = trialDir({ "claude-code.txt": lines(result("error_max_turns", true)) });
    expect(readAgentRun("claude-code", model, dir, harborUsage, null)).toMatchObject({
      claimedDone: false,
      stop: "step_budget",
    });
  });
});

describe("readAgentRun for an agent it does not know", () => {
  it("reads nothing, rather than guessing what its log means", () => {
    const dir = trialDir({ "codex.txt": lines({ type: "turn.completed" }) });
    expect(readAgentRun("terminus-2", "openai/gpt-6-luna", dir, harborUsage, null)).toBeNull();
    expect(readAgentRun("toString", "openai/gpt-6-luna", dir, harborUsage, null)).toBeNull();
  });
});
