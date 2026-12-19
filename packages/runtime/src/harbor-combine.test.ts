import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { combineRuns } from "./harbor-combine.ts";
import { readJob, summarise } from "./harbor-report.ts";
import { renderReport } from "./harbor-report-markdown.ts";

/** Run 48222762578, cut to five of its trials, as its artifact holds them. */
const CUT_OFF_RUN = fileURLToPath(
  new URL("../fixtures/provider-cutoff/nap-compare-review-uncapped-48222762578", import.meta.url),
);

const ORIGINAL_JOB = "nap-compare-review-uncapped-48222762578";
const RERUN_JOB = "nap-compare-review-uncapped-rerun-48300000001";
const REPO = "mangit955/nap";

function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8"));
}
function writeJsonFile(path: string, body: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(body, null, 2));
}

/** A copy of run 48222762578's five trials, under its own name, to combine from. */
function original(root: string): string {
  const dir = join(root, ORIGINAL_JOB);
  cpSync(CUT_OFF_RUN, dir, { recursive: true });
  return dir;
}

type Rerun = { task: string; reward?: number; finished?: boolean; model?: string };

/**
 * A rerun's job directory, each trial made from the original's trial of the same task: the same
 * result as Harbor and Nap wrote it, renamed, with the reward and ending a rerun gave.
 */
function rerun(root: string, trials: Rerun[], name = RERUN_JOB): string {
  const dir = join(root, name);
  const source = readJsonFile(join(CUT_OFF_RUN, "config.json"));
  const tasks = trials.map((t) => `terminal-bench/${t.task}`);
  const datasets = (source.datasets as Record<string, unknown>[]).map((d) => ({
    ...d,
    task_names: tasks,
  }));
  writeJsonFile(join(dir, "config.json"), { job_name: name, datasets });
  writeJsonFile(join(dir, "lock.json"), {
    trials: tasks.map((task) => ({ task: { name: task } })),
  });
  writeFileSync(join(dir, "report.md"), "# the rerun's own report\n");
  for (const { task, reward = 1, finished = true, model } of trials) {
    if (!finished) continue;
    const [from] = readJob(CUT_OFF_RUN).trials.filter((t) => t.task === `terminal-bench/${task}`);
    if (from?.trial == null) throw new Error(`no ${task} in the fixture`);
    const trial = `${task}__rerun`;
    cpSync(join(CUT_OFF_RUN, from.trial), join(dir, trial), { recursive: true });
    const result = readJsonFile(join(dir, trial, "result.json"));
    const agentInfo = result.agent_info as { model_info: Record<string, unknown> };
    writeJsonFile(join(dir, trial, "result.json"), {
      ...result,
      trial_name: trial,
      exception_info: null,
      verifier_result: { rewards: { reward } },
      agent_info: {
        ...agentInfo,
        model_info: { ...agentInfo.model_info, ...(model === undefined ? {} : { name: model }) },
      },
    });
    const nap = readJsonFile(join(dir, trial, "agent", "nap-result.json"));
    writeJsonFile(join(dir, trial, "agent", "nap-result.json"), {
      ...nap,
      status: reward >= 1 ? "completed" : "failed",
      failure: reward >= 1 ? null : { reason: "internal", message: "the agent gave up" },
      ...(model === undefined ? {} : { model }),
    });
  }
  return dir;
}

const kindOf = (dir: string, task: string) => {
  const report = summarise(readJob(dir).trials);
  const row = report.rows.find((r) => r.task === `terminal-bench/${task}`);
  return row?.passed ? "passed" : row?.kind;
};

describe("combineRuns", () => {
  it("replaces a trial the provider cut off with the rerun's, and keeps every other trial", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const out = join(root, "combined");
    const combined = combineRuns(
      original(root),
      rerun(root, [
        { task: "crack-7z-hash", reward: 1 },
        // An honest failure rerun and passed, and a pass rerun and failed: neither may move.
        { task: "break-filter-js-from-html", reward: 1 },
        { task: "adaptive-rejection-sampler", reward: 0 },
        // Cut off as well, after its work was done: the tests passed it, so it stays.
        { task: "tune-mjcf", reward: 0 },
      ]),
      out,
      REPO,
    );

    expect(combined.ok).toBe(true);
    expect(kindOf(out, "crack-7z-hash")).toBe("passed");
    expect(kindOf(out, "break-filter-js-from-html")).toBe("claimed_done_tests_failed");
    expect(kindOf(out, "adaptive-rejection-sampler")).toBe("passed");
    expect(kindOf(out, "tune-mjcf")).toBe("passed");
    expect(kindOf(out, "sanitize-git-repo")).toBe("harbor_timeout");
    expect(readJob(out).trials).toHaveLength(5);
    expect(readJob(out).combined).toEqual({
      original: {
        job: ORIGINAL_JOB,
        run: "https://github.com/mangit955/nap/actions/runs/48222762578",
      },
      rerun: { job: RERUN_JOB, run: "https://github.com/mangit955/nap/actions/runs/48300000001" },
      replaced: [
        {
          task: "terminal-bench/crack-7z-hash",
          original: "crack-7z-hash__2gyEcsh",
          rerun: "crack-7z-hash__rerun",
        },
      ],
      notReplaced: [],
      ignored: [
        { task: "terminal-bench/adaptive-rejection-sampler", original: "passed" },
        { task: "terminal-bench/break-filter-js-from-html", original: "claimed_done_tests_failed" },
        { task: "terminal-bench/tune-mjcf", original: "passed" },
      ],
    });
    // Both runs' own files are kept, out of the way of the trials, with every trial not taken.
    expect(existsSync(join(out, "runs", "original", "lock.json"))).toBe(true);
    expect(existsSync(join(out, "runs", "rerun", "report.md"))).toBe(true);
    expect(existsSync(join(out, "runs", "original", "crack-7z-hash__2gyEcsh"))).toBe(true);
    expect(existsSync(join(out, "runs", "rerun", "tune-mjcf__rerun"))).toBe(true);
    expect(existsSync(join(out, "runs", "original", "tune-mjcf__STvDC9z"))).toBe(false);
    expect(existsSync(join(out, "report.md"))).toBe(false);
  });

  it("names both runs and every replaced trial in the report", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const out = join(root, "combined");
    combineRuns(original(root), rerun(root, [{ task: "crack-7z-hash" }]), out, REPO);
    const job = readJob(out);
    const text = renderReport(summarise(job.trials, job.dataset, job.combined));
    expect(text).toContain("## Combined from a rerun");
    expect(text).toContain(
      "[run 48222762578](https://github.com/mangit955/nap/actions/runs/48222762578)",
    );
    expect(text).toContain(
      "[run 48300000001](https://github.com/mangit955/nap/actions/runs/48300000001)",
    );
    expect(text).toContain(
      "terminal-bench/crack-7z-hash (crack-7z-hash__2gyEcsh → crack-7z-hash__rerun)",
    );
    expect(text).not.toContain("The model provider cut off");
  });

  it("keeps a cut-off the rerun did not finish or did not run, and flags it", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const out = join(root, "combined");
    const combined = combineRuns(
      original(root),
      rerun(root, [{ task: "crack-7z-hash", finished: false }]),
      out,
      REPO,
    );
    expect(combined.ok).toBe(true);
    expect(kindOf(out, "crack-7z-hash")).toBe("provider_cutoff");
    expect(readJob(out).combined?.notReplaced).toEqual([
      { task: "terminal-bench/crack-7z-hash", why: "rerun_unfinished" },
    ]);

    const other = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    combineRuns(original(other), rerun(other, [{ task: "tune-mjcf" }]), join(other, "c"), REPO);
    expect(readJob(join(other, "c")).combined?.notReplaced).toEqual([
      { task: "terminal-bench/crack-7z-hash", why: "not_rerun" },
    ]);
  });

  it.each<[string, (root: string) => string, string]>([
    [
      "a task the original never planned",
      (root) => rerun(root, [{ task: "crack-7z-hash" }, { task: "regex-log", finished: false }]),
      "not in the original run: terminal-bench/regex-log",
    ],
    [
      "a different model",
      (root) => rerun(root, [{ task: "crack-7z-hash", model: "openai/gpt-6-sol" }]),
      "the rerun ran openai/gpt-6-sol, the original openai/gpt-6-luna",
    ],
    [
      "a run of a different kind",
      (root) => rerun(root, [{ task: "crack-7z-hash" }], "nap-compare-review-48300000001"),
      "is a nap-compare-review run, the original a nap-compare-review-uncapped run",
    ],
  ])("refuses a rerun with %s, and writes nothing", (_name, make, refusal) => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const out = join(root, "combined");
    const combined = combineRuns(original(root), make(root), out, REPO);
    expect(combined.ok).toBe(false);
    expect(combined.ok ? "" : combined.error).toContain(refusal);
    expect(existsSync(out)).toBe(false);
  });

  it("names a rerun trial of a task the original never finished, and leaves it unfinished", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const first = original(root);
    const lock = readJsonFile(join(first, "lock.json"));
    writeJsonFile(join(first, "lock.json"), {
      trials: [...(lock.trials as unknown[]), { task: { name: "terminal-bench/bn-fit-modify" } }],
    });
    const again = rerun(root, [{ task: "crack-7z-hash" }]);
    cpSync(join(again, "crack-7z-hash__rerun"), join(again, "bn__rerun"), { recursive: true });
    const result = readJsonFile(join(again, "bn__rerun", "result.json"));
    writeJsonFile(join(again, "bn__rerun", "result.json"), {
      ...result,
      task_name: "terminal-bench/bn-fit-modify",
      trial_name: "bn__rerun",
    });
    const out = join(root, "combined");
    expect(combineRuns(first, again, out, REPO).ok).toBe(true);
    expect(kindOf(out, "bn-fit-modify")).toBe("unfinished");
    expect(readJob(out).combined?.ignored).toEqual([
      { task: "terminal-bench/bn-fit-modify", original: "unfinished" },
    ]);
  });

  it("refuses a task the rerun ran twice: no single trial would stand for it", () => {
    const root = mkdtempSync(join(tmpdir(), "harbor-combine-"));
    const dir = rerun(root, [{ task: "crack-7z-hash" }]);
    cpSync(join(dir, "crack-7z-hash__rerun"), join(dir, "crack-7z-hash__again"), {
      recursive: true,
    });
    const result = readJsonFile(join(dir, "crack-7z-hash__again", "result.json"));
    writeJsonFile(join(dir, "crack-7z-hash__again", "result.json"), {
      ...result,
      trial_name: "crack-7z-hash__again",
    });
    const combined = combineRuns(original(root), dir, join(root, "combined"), REPO);
    expect(combined.ok ? "" : combined.error).toContain(
      "more than one trial in the rerun: terminal-bench/crack-7z-hash",
    );
  });
});
