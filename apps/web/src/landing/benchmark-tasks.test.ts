import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MODEL, P_VALUE, TASKS, type Task } from "./benchmark-tasks.ts";

/**
 * The landing page quotes a funded run, so its numbers must be the report's. The task list is a
 * hand copy (the report is 160 KB of rows the page never draws); this rebuilds the copy from the
 * report and fails on any difference, so a rerun that changes one task's result fails here until
 * the copy is redone.
 */
const REPORT = join(
  import.meta.dirname,
  "../../../../docs/napbench-terminal-bench-compare.report.json",
);

const Side = z.object({
  label: z.string(),
  report: z.object({ models: z.array(z.string()), trials: z.number(), passed: z.number() }),
});
const Comparison = z.object({
  comparison: z.object({
    a: Side,
    b: Side,
    paired: z.number(),
    bothPassed: z.array(z.string()),
    onlyA: z.array(z.string()),
    onlyB: z.array(z.string()),
    neither: z.array(z.string()),
    unpairedA: z.array(z.string()),
    unpairedB: z.array(z.string()),
    pValue: z.number(),
  }),
});

function tasksFromReport(json: unknown): Task[] {
  const { comparison: c } = Comparison.parse(json);
  const named = (ids: string[], nap: boolean, codex: boolean): Task[] =>
    ids.map((id) => [id.replace(/^terminal-bench\//, ""), nap, codex] as const);
  return [
    ...named(c.bothPassed, true, true),
    ...named(c.onlyA, true, false),
    ...named(c.onlyB, false, true),
    ...named(c.neither, false, false),
  ];
}

const report = JSON.parse(readFileSync(REPORT, "utf8"));
const { comparison } = Comparison.parse(report);

describe("the landing page's benchmark numbers", () => {
  it("are the report's tasks and results, in the report's order", () => {
    expect(TASKS).toEqual(tasksFromReport(report));
  });

  it("compare nap with Codex, every task paired, on the model the header names", () => {
    expect([comparison.a.label, comparison.b.label]).toEqual(["nap", "codex"]);
    expect(comparison.unpairedA).toEqual([]);
    expect(comparison.unpairedB).toEqual([]);
    expect(comparison.paired).toBe(TASKS.length);
    for (const side of [comparison.a, comparison.b]) {
      expect(side.report.models).toEqual([MODEL]);
      expect(side.report.trials).toBe(TASKS.length);
    }
    expect(TASKS.filter(([, nap]) => nap)).toHaveLength(comparison.a.report.passed);
    expect(TASKS.filter(([, , codex]) => codex)).toHaveLength(comparison.b.report.passed);
    expect(P_VALUE).toBe(comparison.pValue);
  });

  it("still support the page's claim of a tie, not a win or a loss", () => {
    // The copy says "level with" and "a statistical tie" in words no number feeds; a rerun whose
    // split is significant has to change those words, not just this file.
    expect(P_VALUE).toBeGreaterThan(0.05);
  });

  it("catches a copy that has drifted by a single task", () => {
    const drifted = structuredClone(report);
    drifted.comparison.onlyA = drifted.comparison.onlyA.slice(1);
    drifted.comparison.neither.unshift("terminal-bench/caffe-cifar-10");
    expect(TASKS).not.toEqual(tasksFromReport(drifted));
  });
});
