/**
 * Combines a Benchmark run with a rerun of the trials the model provider cut off in it, into one
 * job directory that `harbor-report.ts` and `harbor-compare.ts` read as one run, and writes its
 * report there.
 *
 *   bun run packages/runtime/scripts/harbor-combine.ts <original-job-dir> <rerun-job-dir> <out-dir> [<owner/repo>]
 *
 * Each job directory is a run's own (`<jobs-dir>/<job-name>`, as its artifact holds it). Only a
 * trial the provider cut off is replaced; `<out-dir>` must not exist. `<owner/repo>` is where the
 * report links the two runs, `mangit955/nap` by default. Exits 1 without writing when the rerun is
 * not a rerun of the original. The reading is `harbor-combine.ts` in `src`; see harbor/README.md,
 * "Rerunning what the provider cut off".
 */

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { combineRuns } from "../src/harbor-combine.ts";
import { readJob, summarise } from "../src/harbor-report.ts";
import { renderReport } from "../src/harbor-report-markdown.ts";

const args = process.argv.slice(2);
const [originalDir, rerunDir, outDir, repo = "mangit955/nap"] = args;
if (
  originalDir === undefined ||
  rerunDir === undefined ||
  outDir === undefined ||
  args.length > 4
) {
  console.error(
    "Usage: bun run packages/runtime/scripts/harbor-combine.ts <original-job-dir> <rerun-job-dir> <out-dir> [<owner/repo>]",
  );
  process.exit(2);
}
if (existsSync(outDir)) {
  console.error(`${outDir} already exists: the combine writes a new job directory.`);
  process.exit(2);
}

const combined = combineRuns(resolve(originalDir), resolve(rerunDir), resolve(outDir), repo);
if (!combined.ok) {
  console.error(`Not combined: ${combined.error}`);
  process.exit(1);
}
const job = readJob(resolve(outDir));
const report = summarise(job.trials, job.dataset, job.combined);
writeFileSync(join(outDir, "report.md"), renderReport(report));
writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
const { replaced, notReplaced, ignored } = combined.value;
console.error(
  `Combined into ${outDir}: ${replaced.length} cut-offs replaced, ${notReplaced.length} left cut off, ` +
    `${ignored.length} rerun trials kept from the first run. ${report.passed} of ${report.trials} passed; ` +
    `report.md and report.json written there.`,
);
