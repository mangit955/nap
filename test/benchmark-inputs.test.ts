import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * The Benchmark workflow's input check, run as the workflow runs it: the step's own script, under
 * bash, with the inputs as environment variables. It is the only thing between a dispatch and a
 * run that spends money, so what it refuses is tested, not read.
 */
const WORKFLOW = join(import.meta.dirname, "..", ".github", "workflows", "benchmark.yml");

const Workflow = parse(readFileSync(WORKFLOW, "utf8")) as {
  jobs: Record<
    string,
    {
      "timeout-minutes"?: number;
      steps: { name?: string; run?: string; "timeout-minutes"?: number }[];
    }
  >;
};
const check = Object.values(Workflow.jobs)
  .flatMap((job) => job.steps)
  .find((step) => step.name === "Check the inputs")?.run;

/** A paid comparison of Nap as it should be dispatched. */
const NAP_COMPARE = {
  SET: "compare",
  AGENT: "nap",
  MODEL: "openai/gpt-6-luna",
  SPEND: "true",
  CONCURRENCY: "2",
  SCRIPTED: "false",
  REVIEW: "true",
  UNCAPPED: "true",
};

function dispatch(inputs: Record<string, string>): { ok: boolean; output: string } {
  const ran = spawnSync("bash", ["-e", "-c", check ?? "exit 99"], {
    env: { PATH: process.env.PATH ?? "", ...inputs },
    encoding: "utf8",
  });
  return { ok: ran.status === 0, output: `${ran.stdout}${ran.stderr}` };
}

describe("the Benchmark workflow's input check", () => {
  it("is found in the workflow", () => {
    expect(check).toBeTypeOf("string");
  });

  it("lets a reviewed, uncapped comparison of Nap through", () => {
    expect(dispatch(NAP_COMPARE)).toEqual({ ok: true, output: "" });
  });

  it("refuses Nap on the compare set without its reviewer", () => {
    const refused = dispatch({ ...NAP_COMPARE, REVIEW: "false" });
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("set review");
  });

  it("refuses Nap on the compare set with its step cap", () => {
    const refused = dispatch({ ...NAP_COMPARE, UNCAPPED: "false" });
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("set uncapped");
  });

  it("leaves the reviewer optional off the compare set, where the baseline is measured", () => {
    expect(dispatch({ ...NAP_COMPARE, SET: "dev", REVIEW: "false" }).ok).toBe(true);
  });

  it("lets another agent run the compare set, which has no reviewer to ask for", () => {
    expect(
      dispatch({ ...NAP_COMPARE, AGENT: "codex", REVIEW: "false", UNCAPPED: "false" }).ok,
    ).toBe(true);
  });

  it("refuses a free model on the compare set, whose shards would share its quota", () => {
    const refused = dispatch({
      ...NAP_COMPARE,
      MODEL: "nvidia/nemotron-3-ultra-550b-a55b:free",
      SPEND: "false",
    });
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("past a free model's quota");
  });

  it("lets a free model run the dev set, which is one runner", () => {
    expect(
      dispatch({
        ...NAP_COMPARE,
        SET: "dev",
        MODEL: "nvidia/nemotron-3-ultra-550b-a55b:free",
        SPEND: "false",
      }).ok,
    ).toBe(true);
  });

  it("lets a scripted wiring check run the compare set either way", () => {
    expect(dispatch({ ...NAP_COMPARE, SCRIPTED: "true", SPEND: "false", REVIEW: "false" }).ok).toBe(
      true,
    );
  });
});

describe("the Benchmark workflow's run step", () => {
  // A job stopped at its own limit may not run the steps after it; a step stopped at its limit
  // fails, and the report and the upload after it, `if: always()`, still run.
  it("is stopped before its job is, so the report is still written", () => {
    const job = Workflow.jobs["terminal-bench"];
    const run = job?.steps.find((step) => step.name === "Run the task set");
    expect(run?.["timeout-minutes"]).toBeLessThan(job?.["timeout-minutes"] ?? 0);
  });
});
