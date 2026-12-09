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

const jobs = [readJob(resolve(jobA)), readJob(resolve(jobB))] as const;
const [a, b] = [jobs[0].trials, jobs[1].trials];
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
// A side combined from a run and its rerun (harbor-combine.ts) says so, so its figures are not read
// as one run's; its own report.md names every replaced trial.
const combinedNotes = jobs.flatMap(({ combined }, n) =>
  combined === null
    ? []
    : [
        `**${n === 0 ? comparison.value.a.label : comparison.value.b.label} is a combined run:** ` +
          `${combined.original.job} with ${combined.replaced.length} provider cut-offs replaced by ` +
          `${combined.rerun.job}; its report.md names each.`,
        "",
      ],
);
writeFileSync(
  join(outDir, "comparison.md"),
  [renderComparison(comparison.value), ...combinedNotes].join("\n"),
);
writeFileSync(join(outDir, "comparison.json"), `${JSON.stringify(comparison.value, null, 2)}\n`);
console.error(`Comparison written to ${join(outDir, "comparison.md")} and comparison.json`);
