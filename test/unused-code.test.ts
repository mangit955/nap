import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareToAllowance, countFindings } from "../scripts/unused-code.ts";

describe("countFindings", () => {
  it("counts each kind across files and says where each finding is", () => {
    const { counts, where } = countFindings({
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
    expect(counts).toEqual({ exports: 3, duplicates: 1, files: 1, dependencies: 1 });
    expect(where.exports).toEqual([
      "packages/shared/src/a.ts: one, two",
      "apps/web/src/c.ts: four",
    ]);
    expect(where.duplicates).toEqual(["packages/shared/src/a.ts: three = default"]);
  });

  it("finds nothing in a clean report", () => {
    expect(countFindings({ issues: [{ file: "a.ts", exports: [], files: [] }] }).counts).toEqual(
      {},
    );
  });
});

describe("compareToAllowance", () => {
  it("passes when every count equals its allowance", () => {
    expect(compareToAllowance({ exports: 2 }, { exports: 2, files: 0 })).toEqual([]);
  });

  it("fails a count that rose, and treats a kind missing from the allowance as zero", () => {
    expect(compareToAllowance({ exports: 3, files: 1 }, { exports: 2 })).toEqual([
      "exports: 3 unused, 2 allowed. Delete them.",
      "files: 1 unused, 0 allowed. Delete them.",
    ]);
  });

  it("fails a count that fell until the allowance is lowered with it, so it only ratchets down", () => {
    expect(compareToAllowance({ exports: 1 }, { exports: 2 })).toEqual([
      'exports: 1 unused, 2 allowed. Lower "exports" to 1 in unused-code-allowance.json.',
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
