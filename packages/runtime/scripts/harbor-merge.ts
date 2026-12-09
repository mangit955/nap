/**
 * Folds the job directories of a split task set's shards into one job directory, which
 * `harbor-report.ts` and `harbor-compare.ts` then read as one run.
 *
 *   bun run packages/runtime/scripts/harbor-merge.ts <set-file> <out-dir> <shard-job-dir>...
 *
 * `<set-file>` is the set the shards split (`harbor/task-sets/...`); `<out-dir>` must not exist.
 * Exits 1 without writing when a task was planned twice or outside the set, and exits 1 after
 * writing when a task of the set was planned by no shard: the report counts those as unfinished,
 * and the run should still show red. The reading is `harbor-merge.ts` in `src`; see
 * harbor/README.md, "Scoring a task set".
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { mergeShards, readTaskSet } from "../src/harbor-merge.ts";

const [setFile, outDir, ...shardDirs] = process.argv.slice(2);
if (setFile === undefined || outDir === undefined) {
  console.error(
    "Usage: bun run packages/runtime/scripts/harbor-merge.ts <set-file> <out-dir> <shard-job-dir>...",
  );
  process.exit(2);
}
if (existsSync(outDir)) {
  console.error(`${outDir} already exists: the merge writes a new job directory.`);
  process.exit(2);
}

const tasks = readTaskSet(resolve(setFile));
const merged = mergeShards(
  shardDirs.map((dir) => resolve(dir)),
  tasks,
  resolve(outDir),
);
if (!merged.ok) {
  console.error(`Not merged: ${merged.error}`);
  process.exit(1);
}
console.error(
  `Merged ${shardDirs.length} shards into ${outDir}: ${merged.value.planned} trials planned of ${tasks.length} tasks.`,
);
if (merged.value.missing.length > 0) {
  console.error(
    `No shard planned ${merged.value.missing.length} tasks, counted as unfinished: ${merged.value.missing.join(", ")}`,
  );
  process.exit(1);
}
