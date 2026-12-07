/**
 * Compares two Harbor jobs on the same tasks, one agent each: `comparison.md` and
 * `comparison.json`.
 *
 *   bun run packages/runtime/scripts/harbor-compare.ts <job-dir-a> <job-dir-b> <out-dir>
 *
 * Each `<job-dir>` is a job's own directory, as `harbor-report.ts` takes it. The reading is
 * `harbor-compare.ts` in `src`; see harbor/README.md, "Comparing agents".
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { comparePaired, renderComparison } from "../src/harbor-compare.ts";
import { readJob } from "../src/harbor-report.ts";

const args = process.argv.slice(2);
const [jobA, jobB, outDir] = args;
if (jobA === undefined || jobB === undefined || outDir === undefined || args.length !== 3) {
  console.error(
    "Usage: bun run packages/runtime/scripts/harbor-compare.ts <job-dir-a> <job-dir-b> <out-dir>",
  );
  process.exit(2);
}

const a = readJob(resolve(jobA)).trials;
const b = readJob(resolve(jobB)).trials;
for (const [dir, trials] of [
  [jobA, a],
  [jobB, b],
] as const)
  if (trials.length === 0) {
    console.error(
      `No trials in ${dir}: expected one subdirectory per trial, each with result.json.`,
    );
    process.exit(1);
  }

const comparison = comparePaired(a, b);
if (!comparison.ok) {
  console.error(comparison.error);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "comparison.md"), renderComparison(comparison.value));
writeFileSync(join(outDir, "comparison.json"), `${JSON.stringify(comparison.value, null, 2)}\n`);
console.error(`Comparison written to ${join(outDir, "comparison.md")} and comparison.json`);
