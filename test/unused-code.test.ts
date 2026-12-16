import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareToAllowance, countFindings, readKnipReport } from "../scripts/unused-code.ts";

describe("countFindings", () => {
  it("counts each kind across files and says where each finding is", () => {
    const report = JSON.stringify({
      issues: [
        {
          file: "packages/shared/src/a.ts",
          exports: [{ name: "one" }, { name: "two" }],
          types: [],
          duplicates: [[{ name: "three" }, { name: "default" }]],
        },
        { file: "packages/shared/src/b.ts", files: [{ name: "packages/shared/src/b.ts" }] },
        { file: "apps/web/package.json", dependencies: [{ name: "left-pad" }], exports: [] },
        { file: "apps/web/src/c.ts", exports: [{ name: "four" }] },
      ],
    });
    const { counts, where } = countFindings(readKnipReport(report));
    expect(counts).toEqual({ exports: 3, duplicates: 1, files: 1, dependencies: 1 });
    expect(where.exports).toEqual([
      "packages/shared/src/a.ts: one, two",
      "apps/web/src/c.ts: four",
    ]);
    expect(where.duplicates).toEqual(["packages/shared/src/a.ts: three = default"]);
  });

  it("finds nothing in a clean report", () => {
    expect(
      countFindings(
        readKnipReport(JSON.stringify({ issues: [{ file: "a.ts", exports: [], files: [] }] })),
      ).counts,
    ).toEqual({});
  });
});

describe("readKnipReport", () => {
  // A kind in a shape the script did not know would be counted as zero, and the gate would pass
  // while checking nothing.
  it("refuses a report whose findings are not lists of names", () => {
    expect(() =>
      readKnipReport(JSON.stringify({ issues: [{ file: "a.ts", exports: 2 }] })),
    ).toThrow();
    expect(() =>
      readKnipReport(JSON.stringify({ issues: [{ file: "a.ts", exports: [{ symbol: "x" }] }] })),
    ).toThrow();
  });

  it("reads what the installed knip prints for this repo", { timeout: 30_000 }, () => {
    const knip = spawnSync(
      "bunx",
      ["knip", "--no-progress", "--no-config-hints", "--reporter", "json", "--no-exit-code"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    expect(knip.status, knip.stderr).toBe(0);
    expect(readKnipReport(knip.stdout).issues.length).toBeGreaterThan(0);
  });
});

describe("compareToAllowance", () => {
  it("passes when every count equals its allowance", () => {
    expect(compareToAllowance({ exports: 2 }, { exports: 2, files: 0 })).toEqual([]);
  });

  it("fails a count that rose, and treats a kind missing from the allowance as zero", () => {
    expect(compareToAllowance({ exports: 3, files: 1 }, { exports: 2 })).toEqual([
      { kind: "exports", found: 3, allowed: 2 },
      { kind: "files", found: 1, allowed: 0 },
    ]);
  });

  it("fails a count that fell until the allowance is lowered with it, so it only ratchets down", () => {
    expect(compareToAllowance({ exports: 1 }, { exports: 2 })).toEqual([
      { kind: "exports", found: 1, allowed: 2 },
    ]);
  });
});

describe("the unused-code gate", () => {
  it("blocks CI's check job", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = ci.jobs.check.steps.map((step: { run?: string }) => step.run);
    expect(runs).toContain("bun run unused-code");
  });

  it("is the script package.json names, and the allowance it reads exists and parses", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.scripts["unused-code"]).toBe("bun scripts/unused-code.ts");
    const allowance = JSON.parse(readFileSync("unused-code-allowance.json", "utf8"));
    expect(Object.values(allowance).every((count) => Number.isInteger(count))).toBe(true);
  });
});
