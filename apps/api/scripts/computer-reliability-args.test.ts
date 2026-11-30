import { describe, expect, it } from "vitest";
import { parseReliabilityArgs, scriptedTestTurn, spendStop } from "./computer-reliability-args.ts";

describe("parseReliabilityArgs", () => {
  it("defaults to the scripted model, every app, ten runs each", () => {
    expect(parseReliabilityArgs([])).toEqual({
      ok: true,
      value: {
        model: null,
        apps: ["cart", "notes", "kanban"],
        runs: 10,
        out: null,
        allowSpend: false,
        maxSpendUsd: null,
        e2b: null,
      },
    });
  });

  it("reads a model, a subset of apps, a run count, an output directory and spend consent", () => {
    const parsed = parseReliabilityArgs([
      "--model=anthropic/claude-sonnet-5",
      "--apps=kanban,cart",
      "--runs=3",
      "--out=somewhere",
      "--allow-spend",
      "--max-spend=1",
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        model: "anthropic/claude-sonnet-5",
        apps: ["kanban", "cart"],
        runs: 3,
        out: "somewhere",
        allowSpend: true,
        maxSpendUsd: 1,
        e2b: null,
      },
    });
  });

  it("runs on a real E2B machine only with spend consent, from the project template or another", () => {
    const paid = ["--allow-spend", "--max-spend=0.5"];
    expect(parseReliabilityArgs(["--e2b", ...paid])).toMatchObject({
      ok: true,
      value: { e2b: "nap-vite-react" },
    });
    expect(parseReliabilityArgs(["--e2b=nap-scratch", ...paid])).toMatchObject({
      ok: true,
      value: { e2b: "nap-scratch" },
    });
    expect(parseReliabilityArgs(["--e2b"]).ok).toBe(false);
  });

  it.each([
    ["--model=custom/text-only"],
    ["--apps=cart,unknown"],
    ["--apps="],
    ["--runs=0"],
    ["--runs=1.5"],
    ["--runs=101"],
    ["--out="],
    ["--max-spend=0"],
    ["--max-spend=lots"],
    ["--max-spend=1"],
    ["--allow-spend"],
    ["--runs=2", "--runs=3"],
    ["--verbose"],
    ["--e2b=", "--allow-spend", "--max-spend=1"],
    ["--e2b=has space", "--allow-spend", "--max-spend=1"],
  ])("refuses %j", (...args) => {
    expect(parseReliabilityArgs(args).ok).toBe(false);
  });
});

describe("spendStop", () => {
  it("lets every run start when there is no cap", () => {
    expect(spendStop(null, null, null)).toBeNull();
  });

  it("lets a run start while the key has spent less than the cap", () => {
    expect(spendStop(0.8, 10, 10.5)).toBeNull();
  });

  it("stops once the key has spent the cap", () => {
    expect(spendStop(0.8, 10, 10.8)).toMatch(/spent \$0\.8000 of the \$0\.8 cap/);
  });

  it.each([
    [null, 10.2],
    [10, null],
  ])("stops a capped pass whose usage cannot be read (start %s, now %s)", (start, now) => {
    // A cap that cannot be checked is no cap: an unreadable starting figure must not let every
    // paid run start unchecked.
    expect(spendStop(0.8, start, now)).toMatch(/cannot be enforced/);
  });
});

describe("scriptedTestTurn", () => {
  it("records setup, declares an assertion before input, and gives its verdict a step later", () => {
    const turn = scriptedTestTurn();
    const calls = turn.flatMap((response) => response.toolCalls ?? []);
    const actions = calls.map((call) => (call.input as { actions: { action: string }[] }).actions);
    expect(calls.every((call) => call.name === "computer")).toBe(true);
    // Setup and its screenshot, then the declaration and the input, then the verdict alone.
    expect(actions.map((batch) => batch.map((action) => action.action))).toEqual([
      ["annotate", "screenshot"],
      ["annotate", "annotate", "annotate", "left_click", "wait", "screenshot"],
      ["annotate"],
    ]);
    expect(turn.at(-1)?.toolCalls).toBeUndefined();
  });
});
