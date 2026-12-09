import { describe, expect, it } from "vitest";
import type { AgentRun } from "./harbor-agents.ts";
import { comparePaired, exactMcNemar, renderComparison } from "./harbor-compare.ts";
import type { TrialRecord } from "./harbor-report.ts";

function run(agent: string, claimedDone = true, model = "openai/gpt-6-luna"): AgentRun {
  return {
    agent,
    model,
    claimedDone,
    stop: null,
    failure: null,
    usage: { inputTokens: 1_000, outputTokens: 100 },
    steps: null,
    requests: null,
    durationMs: null,
  };
}

/** One trial per task, passed or not: `"t+"` passed, `"t-"` failed. */
function job(agent: string, ...tasks: string[]): TrialRecord[] {
  return tasks.map((spec) => ({
    task: `terminal-bench/${spec.slice(0, -1)}`,
    trial: `${spec.slice(0, -1)}__x`,
    reward: spec.endsWith("+") ? 1 : 0,
    exception: null,
    model: "openai/gpt-6-luna",
    run: run(agent),
    leaks: [],
  }));
}

describe("exactMcNemar", () => {
  it("is the two-sided exact binomial test on the discordant pairs", () => {
    expect(exactMcNemar(0, 0)).toBe(1);
    expect(exactMcNemar(3, 3)).toBe(1);
    // 6 to 0: 2 * 0.5^6 = 0.03125.
    expect(exactMcNemar(6, 0)).toBeCloseTo(0.03125, 10);
    expect(exactMcNemar(0, 6)).toBeCloseTo(0.03125, 10);
    // 8 to 2: 2 * (1 + 10 + 45) / 1024.
    expect(exactMcNemar(8, 2)).toBeCloseTo(112 / 1024, 10);
  });
});

describe("comparePaired", () => {
  it("pairs the two jobs task by task and lists where they differ", () => {
    const result = comparePaired(
      job("nap", "a+", "b+", "c-", "d-", "e+"),
      job("codex", "a+", "b-", "c+", "d-", "f+"),
    );
    if (!result.ok) throw new Error(result.error);
    const { value } = result;
    expect(value.a.report.agents).toEqual(["nap"]);
    expect(value.b.report.agents).toEqual(["codex"]);
    expect(value.paired).toBe(4);
    expect(value.bothPassed).toEqual(["terminal-bench/a"]);
    expect(value.onlyA).toEqual(["terminal-bench/b"]);
    expect(value.onlyB).toEqual(["terminal-bench/c"]);
    expect(value.neither).toEqual(["terminal-bench/d"]);
    expect(value.unpairedA).toEqual(["terminal-bench/e"]);
    expect(value.unpairedB).toEqual(["terminal-bench/f"]);
    expect(value.pValue).toBe(1);
  });

  it("counts a trial that never finished or hit a harness error as a failure, as the report does", () => {
    const a = job("nap", "a+", "b+");
    const b: TrialRecord[] = [
      {
        task: "terminal-bench/a",
        trial: null,
        reward: null,
        exception: null,
        model: null,
        run: null,
        leaks: [],
      },
      {
        task: "terminal-bench/b",
        trial: "b__x",
        reward: null,
        exception: "RuntimeError",
        model: "openai/gpt-6-luna",
        run: null,
        leaks: [],
      },
    ];
    const result = comparePaired(a, b);
    if (!result.ok) throw new Error(result.error);
    expect(result.value.onlyA).toEqual(["terminal-bench/a", "terminal-bench/b"]);
  });

  it("refuses two jobs on different models, which would compare models, not harnesses", () => {
    const other = job("codex", "a+").map((trial) => ({
      ...trial,
      run: run("codex", true, "openai/gpt-6-terra"),
    }));
    const result = comparePaired(job("nap", "a+"), other);
    expect(result.ok ? "" : result.error).toContain("same model");
    // A side whose agent left nothing readable still has the model Harbor recorded for it, so a
    // job on the wrong model cannot pass as a side that merely failed everything.
    const unread = job("codex", "a-").map((trial) => ({
      ...trial,
      model: "openai/gpt-6-terra",
      run: null,
    }));
    const blind = comparePaired(job("nap", "a+"), unread);
    expect(blind.ok ? "" : blind.error).toContain("same model");
  });

  it("refuses a job where an agent ran out of steps, since no agent here has a cap", () => {
    const capped = job("nap", "a-", "b+");
    const first = capped[0];
    if (first?.run) first.run = { ...first.run, claimedDone: false, stop: "step_budget" };
    const result = comparePaired(capped, job("codex", "a+", "b+"));
    expect(result.ok ? "" : result.error).toContain("nap ran out of steps on terminal-bench/a");
    expect(result.ok ? "" : result.error).toContain("--uncapped");
  });

  it("accepts a job where Nap's context filled, and counts that trial as Nap's failure", () => {
    const full = job("nap", "a-", "b+");
    const first = full[0];
    if (first?.run) first.run = { ...first.run, claimedDone: false, stop: "context_full" };
    const result = comparePaired(full, job("codex", "a+", "b+"));
    if (!result.ok) throw new Error(result.error);
    expect(result.value.onlyB).toEqual(["terminal-bench/a"]);
  });

  it("counts a pass the published answer reached as a failure in the pairs and lists it", () => {
    const leak = { file: "agent/codex.txt", match: "marginlab.ai/explorers/x" };
    const codex = job("codex", "a+", "b+").map((trial) =>
      trial.task === "terminal-bench/a" ? { ...trial, leaks: [leak] } : trial,
    );
    const result = comparePaired(job("nap", "a+", "b+"), codex);
    if (!result.ok) throw new Error(result.error);
    expect(result.value.onlyA).toEqual(["terminal-bench/a"]);
    expect(result.value.b.report.passed).toBe(1);
    const text = renderComparison(result.value);
    expect(text).toContain("| codex | openai/gpt-6-luna | 1 of 2 (50.0%)");
    expect(text).toContain("reached codex on 1 task");
    expect(text).toContain("- terminal-bench/a: `marginlab.ai/explorers/x` in agent/codex.txt");
    expect(text).not.toContain("reached nap");
  });

  it("refuses a job that ran a task more than once, which has no single answer to pair", () => {
    const result = comparePaired(job("nap", "a+", "a-"), job("codex", "a+"));
    expect(result).toEqual({
      ok: false,
      error:
        "the first job ran terminal-bench/a 2 times; a paired comparison needs one trial a task",
    });
  });
});

describe("renderComparison", () => {
  it("puts each agent's pass rate and done-precision side by side, then the pairs", () => {
    const result = comparePaired(job("nap", "a+", "b+", "c-"), job("codex", "a+", "b-", "c-"));
    if (!result.ok) throw new Error(result.error);
    const text = renderComparison(result.value);
    expect(text).toContain("| nap | openai/gpt-6-luna | 2 of 3 (66.7%)");
    expect(text).toContain("| 0, 0 and 0 |");
    expect(text).toContain("| codex | openai/gpt-6-luna | 1 of 3 (33.3%)");
    expect(text).toContain("Passed by nap only (1): terminal-bench/b");
    expect(text).toContain("Passed by codex only (0): none");
    expect(text).toContain("exact McNemar");
  });

  it("counts a trial the provider cut off apart from the agent's failures", () => {
    const nap = job("nap", "a+", "b-");
    const [, b] = nap;
    if (b?.run == null) throw new Error("no trial b");
    b.run = {
      ...b.run,
      claimedDone: false,
      stop: "provider_cutoff",
      failure: "Key limit exceeded",
    };
    const result = comparePaired(nap, job("codex", "a+", "b-"));
    if (!result.ok) throw new Error(result.error);
    expect(renderComparison(result.value)).toContain("| 0, 1 and 0 |");
  });
});
