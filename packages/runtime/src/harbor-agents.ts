/**
 * What one agent did in one Harbor trial, read the same way whichever agent it was, so the
 * benchmark report can put Nap beside another harness on the same model.
 *
 * Each agent states its own ending in its own log, and that is where its **claim of done** comes
 * from: the moment the agent stopped of its own accord and handed back, which is what its user
 * would be shown as finished. Nothing reads any agent's prose, for any agent, so a run that hands
 * back saying it failed still counts as a claim. harbor/README.md, "Comparing agents", says why
 * each agent's claim is what it is.
 *
 * **Tokens** come from one place per agent. Nap counts its own (`nap-result.json`); every other
 * agent's are what Harbor's own adapter for it recorded in the trial's `result.json`. Neither
 * adapter's dollar figure is read: Claude Code prices tokens by Anthropic's list whatever model
 * served them, and Codex's adapter has no price for most OpenRouter ids. The report prices every
 * agent's tokens by one table instead, so the cost comparison is the tokens' comparison.
 *
 * **A provider cut-off** is the model provider refusing every call on billing grounds: the key's
 * spending limit reached, or no credit left. The agent never got to try, so the report files it
 * apart from the agent's own failures, and a rerun may replace it (`harbor-combine.ts`). It is read
 * from the harness's own record of why the run failed, never from what the model wrote: Nap's
 * `failure`, the `turn.failed` that ended a Codex run, a Claude Code result flagged `is_error`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TokenUsage } from "@nap/shared/usage";
import { z } from "zod";
import { HARBOR_TASK_FILES } from "./harbor-task-args.ts";
import { type TaskTurnResult, TaskTurnResultSchema } from "./task-turn.ts";

/** One agent's trial, reduced to what the report compares. */
export type AgentRun = {
  /** Harbor's name for the agent: `nap`, `codex`, `claude-code`. */
  agent: string;
  /** The model as OpenRouter names it, without Harbor's `openrouter/` routing prefix. */
  model: string;
  /** The agent stopped of its own accord and handed back. */
  claimedDone: boolean;
  /**
   * A reason it stopped without claiming that the report files on its own. `context_full` is
   * Nap's context staying full after compaction: the agent's own failure, where `step_budget` is a
   * cap the harness imposed.
   */
  stop: "step_budget" | "context_full" | "model_unavailable" | "provider_cutoff" | null;
  /**
   * The harness's own words for why the run failed, when it failed and said so: Nap's failure
   * message, Codex's error, Claude Code's API error. Never the model's text.
   */
  failure: string | null;
  /** `null` when the agent's adapter recorded no token counts. */
  usage: TokenUsage | null;
  /** The agent's model calls and HTTP requests, where the agent counts them itself. */
  steps: number | null;
  requests: number | null;
  /** The agent's own wall time for Nap; Harbor's timing of the agent's run for the others. */
  durationMs: number | null;
  /** Nap's reviewer, for a run with one (ADR-0036). */
  reviews?: TaskTurnResult["reviews"];
  /** Why the last claim went to the tests unreviewed, for a run with a reviewer. */
  unreviewed?: TaskTurnResult["unreviewed"];
};

/** The token fields of Harbor's `AgentContext`, as `result.json`'s `agent_result` holds them. */
export const HarborAgentResultSchema = z.looseObject({
  n_input_tokens: z.number().nullish(),
  n_cache_tokens: z.number().nullish(),
  n_output_tokens: z.number().nullish(),
});
export type HarborAgentResult = z.infer<typeof HarborAgentResultSchema>;

/**
 * A model provider's refusal on billing grounds, in its own words: OpenRouter's for a key over its
 * spending limit ("Key limit exceeded") and for an account out of credit ("Insufficient credits",
 * "requires more credits"), and the wordings Harbor's adapters file as a usage limit for the
 * providers behind them. Narrow on purpose: a rate limit passes on its own and is the agent's
 * harness to ride out, so it is not here, and anything not matched stays the agent's failure.
 */
const PROVIDER_REFUSAL =
  /key limit exceeded|insufficient credits|requires more credits|no credits remaining|credit balance is too low|unpaid invoice/i;

export function isProviderRefusal(text: string | null | undefined): boolean {
  return typeof text === "string" && PROVIDER_REFUSAL.test(text);
}

/**
 * Words a billing refusal might use, wider than `PROVIDER_REFUSAL`. A failure with them that is
 * not a known refusal stays the agent's; the report names it for a person to check, as a guess
 * never moves a failure off the agent. Kept beside the known refusals so the two grow together.
 */
const BILLING_WORDS = /credit|billing|quota|payment|spend|key limit|\b402\b/i;

export function mentionsBilling(text: string): boolean {
  return BILLING_WORDS.test(text);
}

/**
 * Nap's `budget_exceeded` covers three limits, told apart by the turn's `budget`: a step cap and a
 * token budget are caps the harness set, which a comparison refuses; a full context is the agent
 * failing at its job, which counts against it like any other failure. A result written before
 * `budget` was recorded cannot say, and reads as a cap, which is what it meant then.
 */
function napStop(failure: TaskTurnResult["failure"]): AgentRun["stop"] {
  // Nap files a refusal as `internal` when the provider says not to retry, `model_unavailable`
  // when it does; either way the provider stopped the run.
  if (isProviderRefusal(failure?.message)) return "provider_cutoff";
  if (failure?.reason === "model_unavailable") return "model_unavailable";
  if (failure?.reason !== "budget_exceeded") return null;
  return failure.budget === "context" ? "context_full" : "step_budget";
}

export function napRun(nap: TaskTurnResult): AgentRun {
  return {
    agent: "nap",
    model: nap.model,
    claimedDone: nap.status === "completed",
    stop: napStop(nap.failure),
    failure: nap.failure?.message ?? null,
    usage: nap.usage,
    steps: nap.steps,
    requests: nap.requests,
    durationMs: nap.durationMs,
    ...(nap.reviews === undefined ? {} : { reviews: nap.reviews }),
    ...(nap.unreviewed === undefined ? {} : { unreviewed: nap.unreviewed }),
  };
}

/**
 * The agent's run in a trial directory, or `null` when it left nothing this can read, or is an
 * agent this does not know how to read.
 *
 * `model` is the model Harbor was given for the trial; `harbor` is the trial's `agent_result`, and
 * `durationMs` how long Harbor timed the agent's run, used for an agent that does not time itself.
 */
export function readAgentRun(
  agent: string,
  model: string,
  trialDir: string,
  harbor: HarborAgentResult | null,
  durationMs: number | null,
): AgentRun | null {
  if (agent === "nap") {
    const nap = TaskTurnResultSchema.safeParse(
      readJson(join(trialDir, "agent", HARBOR_TASK_FILES.result)),
    );
    return nap.success ? napRun(nap.data) : null;
  }
  // `hasOwn`, as a name from a file must not reach `toString` and the like.
  const adapter = Object.hasOwn(HARBOR_AGENTS, agent) ? HARBOR_AGENTS[agent] : undefined;
  if (adapter === undefined) return null;
  const path = join(trialDir, "agent", adapter.log);
  if (!existsSync(path)) return null;
  return {
    agent,
    model: model.replace(/^openrouter\//, ""),
    ...adapter.ending(readEvents(path)),
    usage: harborUsage(harbor, readCacheWrites(trialDir)),
    steps: null,
    requests: null,
    durationMs,
  };
}

type Ending = Pick<AgentRun, "claimedDone" | "stop" | "failure">;
type AgentEvents = readonly Record<string, unknown>[];

/**
 * `codex exec` runs exactly one turn and ends it with `turn.completed` when the model stops
 * calling tools and answers, `turn.failed` when it cannot go on. Harbor killing it on the task's
 * timeout leaves neither. The last ending counts, in case a retried turn wrote both.
 */
function codexEnding(events: AgentEvents): Ending {
  const endings = events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed");
  const last = endings.at(-1);
  // What ended the run, in codex's own words, never an `item.*`, which carries the model's text:
  // the last turn's `turn.failed`, or with no ending at all, an `error` that was the last event.
  // An earlier `error` codex recovered from says nothing about how the run ended.
  const ending =
    last?.type === "turn.failed"
      ? last.error
      : last === undefined && events.at(-1)?.type === "error"
        ? events.at(-1)
        : null;
  const message =
    typeof ending === "object" && ending !== null && "message" in ending ? ending.message : null;
  const failure = typeof message === "string" ? message : null;
  return {
    claimedDone: last?.type === "turn.completed",
    stop: isProviderRefusal(failure) ? "provider_cutoff" : null,
    failure,
  };
}

/**
 * Claude Code's `--print` session ends with one `result` event: subtype `success` when the model
 * stopped and answered, `error_max_turns` at its turn limit, `error_during_execution` otherwise.
 * `is_error` is also set on a `success` the API cut short, which is not a claim either.
 */
function claudeCodeEnding(events: AgentEvents): Ending {
  const result = events.filter((e) => e.type === "result").at(-1);
  // A result's text is the model's answer unless the session flagged it an error.
  const failure =
    result?.is_error === true && typeof result.result === "string" ? result.result : null;
  return {
    claimedDone: result?.subtype === "success" && result.is_error !== true,
    stop:
      result?.subtype === "error_max_turns"
        ? "step_budget"
        : isProviderRefusal(failure)
          ? "provider_cutoff"
          : null,
    failure,
  };
}

/**
 * Each of Harbor's own adapters this can read: the file the adapter tees the agent's stdout to,
 * inside the trial's `agent/`, and how that log says the run ended. Reading another adapter is one
 * entry here, a row in harbor/README.md's table, and an option in the Benchmark workflow.
 */
const HARBOR_AGENTS: Record<string, { log: string; ending: (events: AgentEvents) => Ending }> = {
  codex: { log: "codex.txt", ending: codexEnding },
  "claude-code": { log: "claude-code.txt", ending: claudeCodeEnding },
};

/**
 * Harbor's counts as Nap's `TokenUsage`: both count the whole prompt, cached part included.
 *
 * `null` for no counts, and for all zeros, which Claude Code's adapter writes when no step carried
 * usage: a trial that ran costs something, and pricing it at nothing would flatter the agent.
 * Cache writes, which `agent_result` has no field for, come from the trajectory; a split that
 * claims more cached than the whole prompt is dropped, leaving it priced as plain input.
 */
function harborUsage(harbor: HarborAgentResult | null, cacheWrites: number): TokenUsage | null {
  const input = harbor?.n_input_tokens;
  const output = harbor?.n_output_tokens;
  if (input == null || output == null || input + output === 0) return null;
  const reads = harbor?.n_cache_tokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(reads > 0 ? { cacheReadTokens: reads } : {}),
    ...(cacheWrites > 0 && reads + cacheWrites <= input ? { cacheWriteTokens: cacheWrites } : {}),
  };
}

/** The part of Harbor's `trajectory.json` (ATIF) where its adapters total cache writes. */
const TrajectoryCacheWritesSchema = z.looseObject({
  final_metrics: z.looseObject({
    extra: z
      .looseObject({
        total_cache_write_input_tokens: z.number().nullish(),
        total_cache_creation_input_tokens: z.number().nullish(),
      })
      .nullish(),
  }),
});

/** Codex's adapter names them one way and Claude Code's another; 0 when neither is there. */
function readCacheWrites(trialDir: string): number {
  const parsed = TrajectoryCacheWritesSchema.safeParse(
    readJson(join(trialDir, "agent", "trajectory.json")),
  );
  const extra = parsed.success ? parsed.data.final_metrics.extra : null;
  return extra?.total_cache_write_input_tokens ?? extra?.total_cache_creation_input_tokens ?? 0;
}

/** Each line that is a JSON object; an adapter tees the agent's stderr in among them. */
function readEvents(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      const parsed = parseJson(line);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? [parsed as Record<string, unknown>]
        : [];
    });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readJson(path: string): unknown {
  try {
    return parseJson(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
