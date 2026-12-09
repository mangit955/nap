/**
 * Several Harbor jobs that each ran one shard of a task set, folded into one job directory.
 *
 * The benchmark workflow splits the compare set across runners so each fits GitHub's job limit
 * (harbor/nap_harbor/shards.py). The result has to read as the one run it stands for: one
 * `lock.json` planning every task, every trial directory side by side, one `config.json` naming
 * the datasets. `readJob` and so `harbor-report.ts` and `harbor-compare.ts` then read it with no
 * notion of shards.
 *
 * The set is checked against the plans, since a split that dropped or doubled a task would
 * otherwise go unnoticed in the pass rate. A task planned twice, or planned but outside the set,
 * stops the merge: no single answer would stand for it. A task no shard planned, because its
 * shard never ran or never uploaded, is planned here, so the report counts it as a trial that
 * never finished, a failure, as one job cut off would.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Result } from "@nap/shared/result";
import { z } from "zod";
import { HarborJobLockSchema, readJson } from "./harbor-report.ts";

/**
 * The part of a shard's config the merge reads; everything else is carried over as it was. Each
 * dataset entry lists that shard's own tasks, so one dataset is one entry per shard until merged.
 */
const DatasetSchema = z.looseObject({
  name: z.string().nullish(),
  ref: z.string().nullish(),
  task_names: z.array(z.string()).nullish(),
});
const ConfigSchema = z.looseObject({ datasets: z.array(DatasetSchema).nullish() });

/** The files Harbor writes at a job's top level, kept per shard under `shards/<name>/`. */
const JOB_FILES = ["config.json", "lock.json", "result.json", "job.log"];

export type MergedShards = {
  /** Trials the merged `lock.json` plans: the set's size when nothing failed the checks. */
  planned: number;
  /** Tasks of the set no shard planned, planned here so the report counts them unfinished. */
  missing: string[];
};

/** A set file's task ids, as `nap_harbor.task_sets.read_ids` reads them. */
export function readTaskSet(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Merges `shardDirs` (each a job directory) into `outDir`, which must not exist yet. */
export function mergeShards(
  shardDirs: string[],
  tasks: string[],
  outDir: string,
): Result<MergedShards, string> {
  const shards = shardDirs.map((dir) => ({
    dir,
    lock: HarborJobLockSchema.safeParse(readJson(join(dir, "lock.json"))),
    config: ConfigSchema.safeParse(readJson(join(dir, "config.json"))),
    trialDirs: existsSync(dir)
      ? readdirSync(dir)
          .sort()
          .filter((entry) => statSync(join(dir, entry)).isDirectory())
      : [],
  }));

  const planned = shards.flatMap((shard) => (shard.lock.success ? shard.lock.data.trials : []));
  const counts = new Map<string, number>();
  for (const trial of planned) counts.set(trial.task.name, (counts.get(trial.task.name) ?? 0) + 1);
  const inSet = new Set(tasks);
  const doubled = [...counts].filter(([, n]) => n > 1).map(([task]) => task);
  if (doubled.length > 0)
    return { ok: false, error: `planned more than once across the shards: ${doubled.join(", ")}` };
  const stray = [...counts.keys()].filter((task) => !inSet.has(task));
  if (stray.length > 0)
    return { ok: false, error: `planned but not in the set: ${stray.join(", ")}` };
  const seen = new Set<string>();
  for (const name of shards.flatMap((shard) => shard.trialDirs)) {
    if (seen.has(name)) return { ok: false, error: `two shards hold a trial named ${name}` };
    seen.add(name);
  }

  const missing = tasks.filter((task) => !counts.has(task));
  mkdirSync(outDir, { recursive: true });
  for (const shard of shards) {
    for (const entry of shard.trialDirs)
      cpSync(join(shard.dir, entry), join(outDir, entry), { recursive: true });
    for (const file of JOB_FILES)
      if (existsSync(join(shard.dir, file)))
        cpSync(join(shard.dir, file), join(outDir, "shards", basename(shard.dir), file));
  }
  const firstLock = shards.find((shard) => shard.lock.success)?.lock.data ?? {};
  const lock = {
    ...firstLock,
    trials: [...planned, ...missing.map((name) => ({ task: { name } }))],
  };
  const configs = shards.flatMap((shard) => (shard.config.success ? [shard.config.data] : []));
  // One entry per dataset and content ref, with every shard's tasks: what one run would record.
  const datasets = new Map<string, z.infer<typeof DatasetSchema>>();
  for (const dataset of configs.flatMap((config) => config.datasets ?? [])) {
    const key = `${dataset.name ?? ""}@${dataset.ref ?? ""}`;
    const seenAs = datasets.get(key);
    const taskNames = [...(seenAs?.task_names ?? []), ...(dataset.task_names ?? [])];
    datasets.set(key, {
      ...(seenAs ?? dataset),
      ...(taskNames.length > 0 && { task_names: taskNames }),
    });
  }
  const config = { ...configs[0], datasets: [...datasets.values()] };
  writeFileSync(join(outDir, "lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(join(outDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
  return { ok: true, value: { planned: lock.trials.length, missing } };
}
