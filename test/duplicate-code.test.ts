import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { JSCPD_ARGS, readJscpdReport, summarize } from "../scripts/duplicate-code.ts";

const place = (name: string, start: number, end: number) => ({ name, start, end });

describe("readJscpdReport and summarize", () => {
  it("counts the clones and their lines, and names both copies of each", () => {
    const report = readJscpdReport(
      JSON.stringify({
        statistics: { total: { clones: 2, duplicatedLines: 30, percentage: 0.1 } },
        duplicates: [
          {
            lines: 18,
            tokens: 90,
            firstFile: place("apps/api/src/a.ts", 10, 27),
            secondFile: place("apps/api/src/b.ts", 40, 57),
          },
          {
            lines: 12,
            tokens: 71,
            firstFile: place("packages/x/src/c.ts", 1, 12),
            secondFile: place("packages/x/src/c.ts", 30, 41),
          },
        ],
      }),
    );
    expect(summarize(report)).toEqual({
      counts: { clones: 2, lines: 30 },
      clones: [
        "apps/api/src/a.ts:10-27 = apps/api/src/b.ts:40-57 (18 lines)",
        "packages/x/src/c.ts:1-12 = packages/x/src/c.ts:30-41 (12 lines)",
      ],
    });
  });

  // A report in a shape the script did not know would count as no clones, and the gate would pass
  // while checking nothing.
  it("refuses a report whose shape it does not know, or whose count disagrees with its list", () => {
    expect(() => readJscpdReport(JSON.stringify({ duplicates: [] }))).toThrow();
    expect(() =>
      readJscpdReport(
        JSON.stringify({
          statistics: { total: { clones: 1, duplicatedLines: 5 } },
          duplicates: [{ lines: 5, firstFile: { path: "a.ts" }, secondFile: { path: "b.ts" } }],
        }),
      ),
    ).toThrow();
    expect(() =>
      readJscpdReport(
        JSON.stringify({
          statistics: { total: { clones: 3, duplicatedLines: 5 } },
          duplicates: [],
        }),
      ),
    ).toThrow("does not match");
  });
});

describe("the rules jscpd runs with", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  // The real jscpd over a tiny tree, so a flag it stops understanding, or one that stops skipping
  // what it should, fails here rather than in a count nobody reads.
  const scan = (root: string): string[] => {
    const output = join(root, "out");
    execFileSync("node_modules/.bin/jscpd", [
      ...JSCPD_ARGS,
      ...["--reporters", "json", "--output", output, "--silent", "--no-tips", root],
    ]);
    return summarize(readJscpdReport(readFileSync(join(output, "jscpd-report.json"), "utf8")))
      .clones;
  };

  it("finds a copied function, and skips copied imports and copies between test files", async () => {
    const root = await mkdtemp(join(tmpdir(), "duplicate-code-"));
    roots.push(root);
    await mkdir(join(root, "src"));
    // A function of about a dozen lines, the size the threshold is set to catch.
    const logic = `export function settle(rows: { id: string; state: string; at: number }[], now: number) {
  const done = rows.filter((row) => row.state === "done" && now - row.at > 60_000);
  const failed = rows.filter((row) => row.state === "failed" && now - row.at > 120_000);
  for (const row of failed) {
    if (row.id.startsWith("retry-")) continue;
    console.log("giving up on", row.id, "after", now - row.at, "milliseconds");
  }
  const kept = rows.filter((row) => !done.includes(row) && !failed.includes(row));
  return { kept, dropped: done.length + failed.length, oldest: Math.min(...kept.map((row) => row.at)) };
}
`;
    const imports = Array.from(
      { length: 30 },
      (_, index) => `import { thing${index} } from "@nap/shared/module-${index}";`,
    ).join("\n");
    await writeFile(join(root, "src/a.ts"), `${imports}\n\n${logic}`);
    await writeFile(join(root, "src/b.ts"), `${imports}\n\nexport const other = 1;\n`);
    await writeFile(join(root, "src/c.ts"), logic.replace("settle", "settleAgain"));
    await writeFile(join(root, "src/a.test.ts"), `${logic}\n`);
    await writeFile(join(root, "src/b.test.ts"), `${logic.replace("settle", "settleTwice")}\n`);

    const clones = scan(root);
    expect(clones).toHaveLength(1);
    expect(clones[0]).toMatch(/src\/a\.ts:\d+-\d+ = .*src\/c\.ts:\d+-\d+/);
  });
});

describe("the duplicate-code gate", () => {
  it("blocks CI's check job", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = ci.jobs.check.steps.map((step: { run?: string }) => step.run);
    expect(runs).toContain("bun run duplicate-code");
  });

  it("is the script package.json names, and the allowance it reads exists and parses", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.scripts["duplicate-code"]).toBe("bun scripts/duplicate-code.ts");
    const allowance = JSON.parse(readFileSync("duplicate-code-allowance.json", "utf8"));
    expect(Object.keys(allowance).sort()).toEqual(["clones", "lines"]);
  });
});
