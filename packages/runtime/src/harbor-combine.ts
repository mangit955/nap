/**
 * A Benchmark run whose trials the model provider cut off, combined with a rerun of just those
 * tasks into one job directory, which `harbor-report.ts` and `harbor-compare.ts` read as one run.
 *
 * A provider cut-off (`harbor-agents.ts`) is the provider refusing every call on billing grounds,
 * so the agent never got to try. Rerunning only those tasks costs a fraction of the whole set; the
 * combine puts each rerun trial in place of the cut-off it stands for. **Only a cut-off is ever
 * replaced.** A trial that passed or failed on its own keeps its first result even when the rerun
 * ran it again, so a rerun can never be used to retry the agent's failures until they pass. A
 * cut-off whose rerun never finished, or that the rerun did not run, stays as it was and is named.
 *
 * The rerun must be the same kind of run as the original (agent, set, flags, as the workflow's job
 * name spells them), on the same model and dataset, and hold each task at most once and only tasks
 * the original planned; anything else is refused before anything is written. The combined
 * directory records both runs and every trial it replaced in `combined.json`, and keeps each run's
 * own files and every trial it did not take under `runs/`, so the partial run stays visible. harbor/README.md, "Rerunning what the
 * provider cut off", says how a rerun is dispatched.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Result } from "@nap/shared/result";
import { type CombinedRuns, failureKind, readJob, type TrialRecord } from "./harbor-report.ts";

/**
 * The kind of run a workflow job name stands for: `<agent>-<set>[-review][-uncapped]`, without
 * the `-rerun` a subset dispatch adds, its run id, or a shard's suffix.
 */
export function runKind(job: string): string {
  return job
    .replace(/-shard-\d+$/, "")
    .replace(/-\d+$/, "")
    .replace(/-rerun$/, "");
}

/** The Actions run a workflow job name ends with, or `null` for a job not named by the workflow. */
function runUrl(job: string, repo: string): string | null {
  const id = /-(\d+)$/.exec(job)?.[1];
  return id === undefined ? null : `https://github.com/${repo}/actions/runs/${id}`;
}

/** Each finished trial by task, or the tasks planned more than once. */
function byTask(trials: readonly TrialRecord[]): Result<Map<string, TrialRecord>, string[]> {
  const counts = new Map<string, number>();
  for (const { task } of trials) counts.set(task, (counts.get(task) ?? 0) + 1);
  const twice = [...counts].filter(([, n]) => n > 1).map(([task]) => task);
  if (twice.length > 0) return { ok: false, error: twice.sort() };
  return {
    ok: true,
    value: new Map(trials.flatMap((t) => (t.trial === null ? [] : [[t.task, t]]))),
  };
}

/**
 * Every model a run's trials name, as the agent recorded it and as Harbor did, so a trial that
 * left no agent result is still checked by Harbor's record.
 */
const modelsOf = (trials: readonly TrialRecord[]) =>
  [...new Set(trials.flatMap((t) => [t.run?.model, t.model].filter((m) => m != null)))].sort();

/**
 * Writes `originalDir` with its cut-offs replaced by `rerunDir`'s trials into `outDir`, which must
 * not exist yet. `repo` (`owner/name`) is where the runs' links point.
 */
export function combineRuns(
  originalDir: string,
  rerunDir: string,
  outDir: string,
  repo: string,
): Result<CombinedRuns, string> {
  const original = readJob(originalDir);
  const rerun = readJob(rerunDir);
  const originalJob = basename(originalDir);
  const rerunJob = basename(rerunDir);

  if (original.combined !== null || rerun.combined !== null)
    return { ok: false, error: "one of the runs is already combined: combine the runs themselves" };
  if (runKind(rerunJob) !== runKind(originalJob))
    return {
      ok: false,
      error: `${rerunJob} is a ${runKind(rerunJob)} run, the original a ${runKind(originalJob)} run`,
    };
  const firstTrials = byTask(original.trials);
  if (!firstTrials.ok)
    return {
      ok: false,
      error: `more than one trial in the original: ${firstTrials.error.join(", ")}`,
    };
  const rerunTrials = byTask(rerun.trials);
  if (!rerunTrials.ok)
    return {
      ok: false,
      error: `more than one trial in the rerun: ${rerunTrials.error.join(", ")}`,
    };
  const planned = new Set(original.trials.map((t) => t.task));
  const stray = [...new Set(rerun.trials.map((t) => t.task))].filter((task) => !planned.has(task));
  if (stray.length > 0)
    return { ok: false, error: `not in the original run: ${stray.sort().join(", ")}` };
  const [firstModels, rerunModels] = [modelsOf(original.trials), modelsOf(rerun.trials)];
  if (rerunModels.some((model) => !firstModels.includes(model)))
    return {
      ok: false,
      error: `the rerun ran ${rerunModels.join(", ")}, the original ${firstModels.join(", ")}`,
    };
  if (original.dataset !== null && rerun.dataset !== null && original.dataset !== rerun.dataset)
    return {
      ok: false,
      error: `the rerun ran ${rerun.dataset}, the original ${original.dataset}`,
    };

  const rerunTasks = new Set(rerun.trials.map((t) => t.task));
  const combined: CombinedRuns = {
    original: { job: originalJob, run: runUrl(originalJob, repo) },
    rerun: { job: rerunJob, run: runUrl(rerunJob, repo) },
    replaced: [],
    notReplaced: [],
    ignored: [],
  };
  const copies: Array<{ from: string; trial: string }> = [];
  for (const trial of [...original.trials].sort((a, b) => a.task.localeCompare(b.task))) {
    const kind = failureKind(trial);
    if (trial.trial === null) {
      // A trial the original never finished is no cut-off: it stays unfinished, and is named.
      if (rerunTasks.has(trial.task))
        combined.ignored.push({ task: trial.task, original: "unfinished" });
      continue;
    }
    const again = rerunTrials.value.get(trial.task);
    if (kind === "provider_cutoff" && again?.trial != null) {
      combined.replaced.push({ task: trial.task, original: trial.trial, rerun: again.trial });
      copies.push({ from: rerunDir, trial: again.trial });
      continue;
    }
    copies.push({ from: originalDir, trial: trial.trial });
    if (kind === "provider_cutoff")
      combined.notReplaced.push({
        task: trial.task,
        why: rerunTasks.has(trial.task) ? "rerun_unfinished" : "not_rerun",
      });
    else if (rerunTasks.has(trial.task))
      combined.ignored.push({ task: trial.task, original: kind ?? "passed" });
  }

  mkdirSync(outDir);
  for (const { from, trial } of copies)
    cpSync(join(from, trial), join(outDir, trial), { recursive: true });
  // The original's plan and config stand for the combined run: it planned every task once.
  // Everything else of each run, its report and the trials not taken (a replaced cut-off, a rerun
  // trial kept out) included, goes under runs/, where the report does not read it.
  for (const [role, dir] of [
    ["original", originalDir],
    ["rerun", rerunDir],
  ] as const) {
    const taken = new Set(copies.filter((c) => c.from === dir).map((c) => c.trial));
    for (const entry of readdirSync(dir))
      if (!taken.has(entry))
        cpSync(join(dir, entry), join(outDir, "runs", role, entry), { recursive: true });
  }
  for (const file of ["lock.json", "config.json"])
    if (existsSync(join(originalDir, file))) cpSync(join(originalDir, file), join(outDir, file));
  writeFileSync(join(outDir, "combined.json"), `${JSON.stringify(combined, null, 2)}\n`);
  return { ok: true, value: combined };
}
