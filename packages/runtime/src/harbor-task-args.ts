/**
 * The command line of `scripts/harbor-task.ts`, the entrypoint Harbor's Python agent starts.
 *
 * Here rather than in the script so the rule that decides whether money is spent is one a test can
 * drive: a model that is not free is refused unless `--spend` says otherwise. A benchmark run on a
 * free model's daily quota that ran out would otherwise be one mistyped `--model` away from a bill.
 */

import { isFreeModel } from "@nap/shared/model-capabilities";
import type { Result } from "@nap/shared/result";

export const HARBOR_TASK_DEFAULTS = {
  /**
   * Model calls one task may make. Terminal-Bench gives a task's agent between 750 and 3,600
   * seconds, which a turn of this many steps fits, and a free model's quota is counted in
   * requests: each step is at least one, and up to three when the provider retries it.
   */
  maxSteps: 20,
  /**
   * What `--uncapped` sets both the step cap and the agent's billed-token budget to: more than a
   * task's timeout leaves room to spend, so the timeout is the only limit. For scoring Nap beside
   * another harness, none of which caps itself here (harbor/README.md, "Comparing agents").
   */
  uncapped: 1_000_000_000,
  maxOutputTokens: 8_192,
  effort: "medium",
} as const;

/**
 * What the entrypoint reads from and writes to the job directory. `harbor/nap_harbor/trial.py`
 * names the same files; `harbor-task-args.test.ts` reads it to keep the two in step.
 */
export const HARBOR_TASK_FILES = {
  instruction: "instruction.md",
  result: "nap-result.json",
  trajectory: "trajectory.jsonl",
} as const;

/**
 * The model a `--scripted` run records. Not an OpenRouter id, so nothing prices it and no report
 * mistakes a wiring check for a measurement.
 */
export const SCRIPTED_MODEL = "nap/scripted";

export type HarborTaskOptions = {
  /** Harbor's directory for this trial's agent: the instruction is read from it, results go to it. */
  jobDir: string;
  model: string;
  maxSteps: number;
  /** The agent's billed-token budget for the turn; `null` keeps the product's default. */
  maxTokens: number | null;
  /** Both caps lifted, so the task's own timeout is the only limit. */
  uncapped: boolean;
  spend: boolean;
  /**
   * Run on a scripted model instead of OpenRouter: no key, no network, no spend. It proves the
   * entrypoint's wiring — the channel, the result file, stopping when Harbor closes stdin — and
   * nothing about the agent.
   */
  scripted: boolean;
  /** Review the work before the turn's claim stands, as an imported repository's job is (ADR-0036). */
  review: boolean;
  /**
   * The seconds Harbor gives the agent before it stops the trial, which the agent is told; `null`
   * when Harbor set none or `agent.py` could not read it.
   */
  timeLimitSeconds: number | null;
};

export const HARBOR_TASK_USAGE = [
  "Usage: bun run packages/runtime/scripts/harbor-task.ts --job-dir=<dir> --model=<id> [options]",
  "",
  `  --max-steps=<n>   Model calls allowed in the turn (default ${HARBOR_TASK_DEFAULTS.maxSteps}); each is up to 3 requests`,
  "  --uncapped        No step cap and no token budget: the task's own timeout is the only limit",
  "  --spend           Allow a model that is not free (an OpenRouter id without `:free`)",
  `  --scripted        Ignore --model and run a scripted model, recorded as ${SCRIPTED_MODEL}: free, no key`,
  "  --review          Have Nap's reviewer check the work when the agent claims done (ADR-0036)",
  "  --time-limit=<s>  Seconds until Harbor stops the trial: the agent is told, and a review stops before it",
  "",
  "Started by harbor/nap_harbor/agent.py, which answers its commands on stdin; see harbor/README.md.",
].join("\n");

export function parseHarborTaskArgs(argv: readonly string[]): Result<HarborTaskOptions, string> {
  const known = new Set([
    "job-dir",
    "model",
    "max-steps",
    "uncapped",
    "spend",
    "scripted",
    "review",
    "time-limit",
  ]);
  const flags = new Map<string, string>();
  for (const arg of argv) {
    if (!arg.startsWith("--")) return { ok: false, error: `unexpected argument ${arg}` };
    const separator = arg.indexOf("=");
    const name = separator === -1 ? arg.slice(2) : arg.slice(2, separator);
    if (!known.has(name)) return { ok: false, error: `unknown flag ${arg}` };
    flags.set(name, separator === -1 ? "true" : arg.slice(separator + 1));
  }

  const jobDir = flags.get("job-dir");
  if (jobDir === undefined || jobDir === "" || jobDir === "true")
    return { ok: false, error: "--job-dir is required" };
  const model = flags.get("model");
  if (model === undefined || model === "" || model === "true")
    return { ok: false, error: "--model is required" };

  const spend = flags.get("spend") === "true";
  const scripted = flags.get("scripted") === "true";
  const review = flags.get("review") === "true";
  if (!scripted && !spend && !isFreeModel(model))
    return {
      ok: false,
      error: `${model} is not a free model; pass --spend to run it, which costs money`,
    };

  const uncapped = flags.get("uncapped") === "true";
  const rawSteps = flags.get("max-steps");
  if (uncapped && rawSteps !== undefined)
    return { ok: false, error: "--uncapped or --max-steps, not both" };
  const maxSteps = uncapped
    ? HARBOR_TASK_DEFAULTS.uncapped
    : rawSteps === undefined
      ? HARBOR_TASK_DEFAULTS.maxSteps
      : Number(rawSteps);
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0)
    return { ok: false, error: `max-steps must be a positive whole number, got "${rawSteps}"` };

  const rawLimit = flags.get("time-limit");
  const timeLimitSeconds = rawLimit === undefined ? null : Number(rawLimit);
  if (timeLimitSeconds !== null && !(Number.isFinite(timeLimitSeconds) && timeLimitSeconds > 0))
    return {
      ok: false,
      error: `time-limit must be a positive number of seconds, got "${rawLimit}"`,
    };

  return {
    ok: true,
    value: {
      jobDir,
      model: scripted ? SCRIPTED_MODEL : model,
      maxSteps,
      maxTokens: uncapped ? HARBOR_TASK_DEFAULTS.uncapped : null,
      uncapped,
      spend,
      scripted,
      review,
      timeLimitSeconds,
    },
  };
}
