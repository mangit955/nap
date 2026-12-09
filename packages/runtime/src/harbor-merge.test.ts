import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeShards, readTaskSet } from "./harbor-merge.ts";
import { readJob } from "./harbor-report.ts";

function write(path: string, body: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
}

const DATASET = { name: "terminal-bench/terminal-bench-2-1", ref: "sha256:abc" };

/** A shard's job directory as Harbor leaves it: its plan, and a finished trial per name given. */
function shard(root: string, name: string, planned: string[], finished: string[] = planned) {
  const dir = join(root, name);
  // As Harbor writes it: the dataset entry lists the shard's own -i tasks.
  write(join(dir, "config.json"), {
    job_name: name,
    datasets: [{ ...DATASET, task_names: planned }],
  });
  write(join(dir, "lock.json"), {
    schema_version: 3,
    trials: planned.map((task) => ({ task: { name: task, digest: "sha256:x" } })),
  });
  write(join(dir, "result.json"), { n_total_trials: planned.length });
  for (const task of finished) {
    const trial = `${task.split("/")[1]}__${name}`;
    write(join(dir, trial, "result.json"), {
      task_name: task,
      trial_name: trial,
      verifier_result: { rewards: { reward: 1.0 } },
    });
  }
  return dir;
}

describe("mergeShards", () => {
  it("folds the shards into one job directory the report reads as one run", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a", "t/b"]), shard(root, "s1", ["t/c"])];

    const merged = mergeShards(dirs, ["t/a", "t/b", "t/c"], out);

    expect(merged).toEqual({ ok: true, value: { planned: 3, missing: [] } });
    const job = readJob(out);
    expect(job.trials.map((t) => [t.task, t.reward]).sort()).toEqual([
      ["t/a", 1],
      ["t/b", 1],
      ["t/c", 1],
    ]);
    expect(job.dataset).toBe("terminal-bench/terminal-bench-2-1@sha256:abc");
    // Each shard's own files are kept beside the trials, where the report does not count them.
    expect(existsSync(join(out, "shards", "s1", "lock.json"))).toBe(true);
  });

  it("counts a trial a shard planned but never finished as unfinished, as one job would", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a", "t/b"], ["t/a"]), shard(root, "s1", ["t/c"])];

    expect(mergeShards(dirs, ["t/a", "t/b", "t/c"], out).ok).toBe(true);
    const unfinished = readJob(out).trials.filter((t) => t.trial === null);
    expect(unfinished.map((t) => t.task)).toEqual(["t/b"]);
  });

  it("plans every task no shard planned, so a lost shard's tasks count as failures", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a"]), join(root, "s1-never-uploaded")];

    const merged = mergeShards(dirs, ["t/a", "t/b", "t/c"], out);

    expect(merged).toEqual({ ok: true, value: { planned: 3, missing: ["t/b", "t/c"] } });
    const trials = readJob(out).trials;
    expect(trials).toHaveLength(3);
    expect(trials.filter((t) => t.trial === null).map((t) => t.task)).toEqual(["t/b", "t/c"]);
  });

  it("refuses a task two shards planned, and writes nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a", "t/b"]), shard(root, "s1", ["t/b"])];

    expect(mergeShards(dirs, ["t/a", "t/b"], out)).toEqual({
      ok: false,
      error: "planned more than once across the shards: t/b",
    });
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a task outside the set", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const dirs = [shard(root, "s0", ["t/a", "t/stray"])];

    expect(mergeShards(dirs, ["t/a"], join(root, "merged"))).toEqual({
      ok: false,
      error: "planned but not in the set: t/stray",
    });
  });

  it("refuses two shards with a trial directory of the same name", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const dirs = [shard(root, "s0", ["t/a"]), shard(root, "s1", ["t/b"])];
    write(join(dirs[1] ?? "", "a__s0", "result.json"), { task_name: "t/a", trial_name: "a__s0" });

    const merged = mergeShards(dirs, ["t/a", "t/b"], join(root, "merged"));
    expect(merged).toEqual({ ok: false, error: "two shards hold a trial named a__s0" });
  });

  it("names the dataset once, as one run would, with the set's tasks", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a"]), shard(root, "s1", ["t/b"])];

    expect(mergeShards(dirs, ["t/a", "t/b"], out).ok).toBe(true);
    expect(readJob(out).dataset).toBe("terminal-bench/terminal-bench-2-1@sha256:abc");
    const config = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
    expect(config.datasets).toEqual([{ ...DATASET, task_names: ["t/a", "t/b"] }]);
  });

  it("keeps every dataset the shards resolved, once each", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-shards-"));
    const out = join(root, "merged");
    const dirs = [shard(root, "s0", ["t/a"]), shard(root, "s1", ["t/b"])];
    const other = { name: DATASET.name, ref: "sha256:def" };
    write(join(dirs[1] ?? "", "config.json"), { datasets: [other] });

    expect(mergeShards(dirs, ["t/a", "t/b"], out).ok).toBe(true);
    expect(readJob(out).dataset).toBe(
      "terminal-bench/terminal-bench-2-1@sha256:abc, terminal-bench/terminal-bench-2-1@sha256:def",
    );
    expect(JSON.parse(readFileSync(join(out, "config.json"), "utf8")).job_name).toBe("s0");
  });
});

describe("readTaskSet", () => {
  it("reads a set file's ids, skipping comments and blank lines", () => {
    const path = join(mkdtempSync(join(tmpdir(), "harbor-set-")), "set.txt");
    writeFileSync(path, "# header\nterminal-bench/a\n\n  terminal-bench/b  \n");
    expect(readTaskSet(path)).toEqual(["terminal-bench/a", "terminal-bench/b"]);
  });
});
