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

type Step = {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
  "timeout-minutes"?: number;
};
const Workflow = parse(readFileSync(WORKFLOW, "utf8")) as {
  jobs: Record<string, { "timeout-minutes"?: number; env?: Record<string, string>; steps: Step[] }>;
};
const SHARDS = join(import.meta.dirname, "..", "harbor", "nap_harbor", "shards.py");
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

describe("the Benchmark workflow's shards", () => {
  const shardJob = Workflow.jobs["terminal-bench"];
  const run = shardJob?.steps.find((step) => step.name === "Run the task set");

  // A job stopped at its own limit may not run the steps after it; a step stopped at its limit
  // fails, and the report and the upload after it, `if: always()`, still run.
  // The gap pays for checkout, freeing disk and installing before the run, and the upload after.
  it("stops the run step well before its job, so the report is still written", () => {
    const gap = (shardJob?.["timeout-minutes"] ?? 0) - (run?.["timeout-minutes"] ?? Infinity);
    expect(gap).toBeGreaterThanOrEqual(20);
  });

  // The split sizes each shard to its budget; a run step stopped sooner would cut off trials the
  // split promised room for.
  it("gives the run step at least the budget the split sizes each shard to", () => {
    const budget = /^BUDGET_MINUTES = (\d+)$/m.exec(readFileSync(SHARDS, "utf8"))?.[1];
    expect(Number(budget)).toBeGreaterThan(0);
    expect(run?.["timeout-minutes"]).toBeGreaterThanOrEqual(Number(budget));
  });

  // The split depends on how many trials run at once; one sized for four and run at two would
  // take twice as long as it was sized for.
  it("splits the set and picks a shard at the concurrency the run uses", () => {
    const split = Workflow.jobs.plan?.steps.find((step) => step.name === "Split the set")?.run;
    expect(split).toContain('nap_harbor.shards "$SET" "$CONCURRENCY")');
    expect(run?.run).toContain('nap_harbor.shards "$SET" "$CONCURRENCY" "$SHARD")');
    expect(run?.run).toContain('-n "$CONCURRENCY"');
  });

  it("downloads, in the report job, every artifact a shard uploads", () => {
    const upload = shardJob?.steps.find((step) => step.uses?.startsWith("actions/upload-artifact"));
    const download = Workflow.jobs.report?.steps.find((step) =>
      step.uses?.startsWith("actions/download-artifact"),
    );
    // A shard's suffix, as the expression in its job's env gives it for a split set.
    expect(shardJob?.env?.SHARD_SUFFIX).toContain("format('-shard-{0}', matrix.shard)");
    const suffix = ["$", "{{ env.SHARD_SUFFIX }}"].join("");
    const uploaded = upload?.with?.name?.replace(suffix, "-shard-3");
    // The pattern is a fixed prefix and one trailing star, which the shard number fills.
    const pattern = download?.with?.pattern ?? "";
    expect(pattern).toMatch(/^[^*]+-shard-\*$/);
    expect(uploaded).toBe(`${pattern.slice(0, -1)}3`);
  });
});
