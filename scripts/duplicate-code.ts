// Fails when a block of code is copied rather than shared: an agent that finds three copies of a
// pattern cannot tell which one is right, fixes one, and the others drift. jscpd finds the copies;
// this holds their number, and the lines they span, to duplicate-code-allowance.json, which may
// only go down.
//
//   bun run duplicate-code
//
// A count above its allowance fails, listing every clone: one of them is new. A count below it
// fails too, until the allowance is lowered to match in the same change, so each cleanup locks in.
// What the allowance still holds was not cheap to share safely; each goes when its area next
// changes, and a rise lists every clone.
// CI's `check` job and check:changed both run this. Tested in test/duplicate-code.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { compareToAllowance } from "./unused-code.ts";

/** What jscpd reads, and what counts as a clone. Each line says why. */
export const JSCPD_ARGS = [
  // TypeScript and JavaScript: the whole product. harbor/ is Python and has its own gates.
  ["--format", "typescript,tsx,javascript"],
  // A scan that reads no files finds no clones; without this an allowance of zero would pass it.
  ["--fail-on-empty"],
  // About a dozen lines of code. Smaller, and the report fills with the few lines every route or
  // React component opens with, which sharing would only hide behind a helper with one job. At
  // 50 tokens, jscpd's default, source had 64 clones, mostly those; at 70, 20, mostly real copies.
  ["--min-tokens", "70"],
  // Two files importing the same modules have copied nothing. A run of import lines is skipped
  // before matching, so it neither makes a clone nor lengthens one.
  ["--ignore-pattern", String.raw`(?m)^import\s[^;]*;`],
  // Exact copies only: no --ignore-identifiers. Matching renamed copies too would add 19 clones,
  // among them two Zod unions of the same frame names and a minified bundle in public/, which no
  // one should have to "share". A copy whose names were all changed is not caught.
  // Test files spell out their own setup and their own table of cases, so each reads alone; with
  // these formats at jscpd's default size they held 650 of 715 clones, none a copy of product logic. Shared
  // fixtures and fakes live outside test files (`testing/`, `test/`), and those are scanned.
  // .gitignore'd files (node_modules, builds, .scratch) are skipped by jscpd itself.
  ["--ignore", "harbor/**,**/*.test.ts,**/*.test.tsx,**/*.test-d.ts"],
].flat();

// jscpd's JSON reporter, the parts this reads. Strict on purpose: a report in a shape this does not
// know would otherwise count as no clones, and the gate would pass while checking nothing.
const Place = z.object({ name: z.string(), start: z.int(), end: z.int() });
const JscpdReportSchema = z.object({
  statistics: z.object({
    total: z.object({ clones: z.int().nonnegative(), duplicatedLines: z.int().nonnegative() }),
  }),
  duplicates: z.array(z.object({ lines: z.int(), firstFile: Place, secondFile: Place })),
});
type JscpdReport = z.infer<typeof JscpdReportSchema>;

/** jscpd's JSON report, parsed; throws on a shape this script does not know. */
export function readJscpdReport(json: string): JscpdReport {
  const report = JscpdReportSchema.parse(JSON.parse(json));
  if (report.duplicates.length !== report.statistics.total.clones)
    throw new Error("jscpd's clone count does not match the clones it listed.");
  return report;
}

/** The counts the allowance holds, and one line per clone, for the message. */
export function summarize(report: JscpdReport): {
  counts: { clones: number; lines: number };
  clones: string[];
} {
  const where = ({ name, start, end }: z.infer<typeof Place>) => `${name}:${start}-${end}`;
  return {
    counts: {
      clones: report.statistics.total.clones,
      lines: report.statistics.total.duplicatedLines,
    },
    clones: report.duplicates.map(
      (clone) => `${where(clone.firstFile)} = ${where(clone.secondFile)} (${clone.lines} lines)`,
    ),
  };
}

const AllowanceSchema = z.strictObject({
  clones: z.int().nonnegative(),
  lines: z.int().nonnegative(),
});

function main(root: string): number {
  const output = mkdtempSync(join(tmpdir(), "duplicate-code-"));
  try {
    const jscpd = spawnSync(
      join(root, "node_modules/.bin/jscpd"),
      [...JSCPD_ARGS, "--reporters", "json", "--output", output, "--silent", "--no-tips", "."],
      { cwd: root, encoding: "utf8" },
    );
    if (jscpd.status !== 0) {
      console.error(`duplicate-code: jscpd exited ${jscpd.status}\n${jscpd.stderr}`);
      return 2;
    }
    const { counts, clones } = summarize(
      readJscpdReport(readFileSync(join(output, "jscpd-report.json"), "utf8")),
    );
    const allowance = AllowanceSchema.parse(
      JSON.parse(readFileSync(join(root, "duplicate-code-allowance.json"), "utf8")),
    );
    const mismatches = compareToAllowance(counts, allowance);
    if (mismatches.length === 0) {
      console.log("duplicate-code: every count matches duplicate-code-allowance.json.");
      return 0;
    }
    for (const { kind, found, allowed } of mismatches) {
      const prefix = `duplicate-code: ${kind}: ${found} duplicated, ${allowed} allowed.`;
      console.error(
        found > allowed
          ? `${prefix} Share the copy instead.`
          : `${prefix} Lower "${kind}" to ${found} in duplicate-code-allowance.json.`,
      );
    }
    if (mismatches.some(({ found, allowed }) => found > allowed)) {
      console.error("Every clone; one is new:");
      for (const line of clones) console.error(`  ${line}`);
    }
    return 1;
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
