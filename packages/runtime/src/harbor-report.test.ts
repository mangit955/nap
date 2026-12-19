import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateCost } from "@nap/shared/pricing";
import { describe, expect, it } from "vitest";
import { napRun } from "./harbor-agents.ts";
import {
  failureKind,
  readJob,
  readJson,
  summarise,
  type TrialRecord,
  wilsonInterval,
} from "./harbor-report.ts";
import { renderReport } from "./harbor-report-markdown.ts";
import { SCRIPTED_MODEL } from "./harbor-task-args.ts";
import type { TaskTurnResult } from "./task-turn.ts";

const MODEL = "openai/gpt-6-luna";

function nap(overrides: Partial<TaskTurnResult> = {}): TaskTurnResult {
  return {
    status: "completed",
    failure: null,
    model: MODEL,
    requests: 8,
    steps: 8,
    usage: { inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 80_000 },
    durationMs: 60_000,
    workdir: "/app",
    ...overrides,
  };
}

/** A trial of Nap's agent; `nap` stands for the result its entrypoint wrote, `null` for none. */
function trial({
  nap: result = nap(),
  ...overrides
}: Partial<TrialRecord> & { nap?: TaskTurnResult | null } = {}): TrialRecord {
  return {
    task: "terminal-bench/regex-log",
    trial: "regex-log__abc",
    reward: 1,
    exception: null,
    model: MODEL,
    run: result === null ? null : napRun(result),
    leaks: [],
    ...overrides,
  };
}

/** OpenRouter's refusal once the benchmark key's monthly limit ran out (run 48222762578). */
const KEY_LIMIT = "Key limit exceeded (monthly limit). $5.01 of $5.00 used; resets 2027-01-01.";
const cutOff = (reason = "internal"): TaskTurnResult =>
  nap({ status: "failed", failure: { reason, message: KEY_LIMIT } });

/** Run 48222762578, cut to five of its trials, as its artifact holds them. */
const CUT_OFF_RUN = fileURLToPath(
  new URL("../fixtures/provider-cutoff/nap-compare-review-uncapped-48222762578", import.meta.url),
);

const failedOn = (
  reason: string,
  budget?: NonNullable<TaskTurnResult["failure"]>["budget"],
): TaskTurnResult =>
  nap({
    status: "failed",
    failure: { reason, message: "…", ...(budget === undefined ? {} : { budget }) },
  });

describe("wilsonInterval", () => {
  it("brackets the observed rate and stays inside 0 to 1", () => {
    const { low, high } = wilsonInterval(7, 25);
    expect(low).toBeLessThan(7 / 25);
    expect(high).toBeGreaterThan(7 / 25);
    expect(wilsonInterval(0, 25).low).toBe(0);
    expect(wilsonInterval(25, 25).high).toBeCloseTo(1, 12);
  });

  it("spans over thirty points at n=25, which is why one run proves little", () => {
    // The published Wilson interval for 7 of 25 at 95%: 0.143 to 0.476.
    const { low, high } = wilsonInterval(7, 25);
    expect(low).toBeCloseTo(0.143, 3);
    expect(high).toBeCloseTo(0.476, 3);
  });

  it("has no interval for no trials", () => {
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
  });
});

describe("failureKind", () => {
  it.each<[string, Parameters<typeof trial>[0], ReturnType<typeof failureKind>]>([
    ["a pass", {}, null],
    [
      "Harbor's own timeout, whatever Nap wrote",
      { reward: 0, exception: "AgentTimeoutError", nap: failedOn("cancelled") },
      "harbor_timeout",
    ],
    [
      "an environment that never came up",
      { reward: null, exception: "RuntimeError", nap: null },
      "harness_error",
    ],
    ["the step budget", { reward: 0, nap: failedOn("budget_exceeded") }, "step_budget"],
    [
      "a context compaction could not empty",
      { reward: 0, nap: failedOn("budget_exceeded", "context") },
      "context_full",
    ],
    [
      "the model unreachable",
      { reward: 0, nap: failedOn("model_unavailable") },
      "model_unavailable",
    ],
    ["a claim of done the tests refuted", { reward: 0 }, "claimed_done_tests_failed"],
    ["any other failed turn", { reward: 0, nap: failedOn("internal") }, "turn_failed"],
    ["no result from the agent", { reward: 0, nap: null }, "no_agent_result"],
    ["no reward and no exception", { reward: null }, "not_scored"],
    ["the provider refusing the key", { reward: 0, nap: cutOff() }, "provider_cutoff"],
    [
      "the provider refusing the key, filed by Nap as worth a retry",
      { reward: 0, nap: cutOff("model_unavailable") },
      "provider_cutoff",
    ],
    [
      // Harbor files rate limits under it too: flagged for a person, never moved off the agent.
      "Harbor filing an agent's exit as a usage limit",
      { reward: null, exception: "ApiUsageLimitError", nap: null },
      "harness_error",
    ],
    ["a cut-off after the work was already done", { reward: 1, nap: cutOff() }, null],
    [
      "Harbor's timeout, even when the provider had refused too",
      { reward: 0, exception: "AgentTimeoutError", nap: cutOff() },
      "harbor_timeout",
    ],
  ])("files %s", (_name, overrides, kind) => {
    expect(failureKind(trial(overrides))).toBe(kind);
  });
});

describe("summarise", () => {
  const trials = [
    trial({ task: "terminal-bench/a" }),
    trial({ task: "terminal-bench/b", reward: 0 }),
    trial({ task: "terminal-bench/c", reward: 0, nap: failedOn("budget_exceeded") }),
    trial({ task: "terminal-bench/d", reward: null, exception: "RuntimeError", nap: null }),
    trial({ task: "terminal-bench/e", trial: null, reward: null, nap: null }),
  ];
  const report = summarise(trials);

  it("counts every planned trial in the pass rate, harness errors and unfinished ones as failures", () => {
    expect(report.trials).toBe(5);
    expect(report.passed).toBe(1);
    expect(report.passRate).toBe(0.2);
    expect(report.interval).toEqual(wilsonInterval(1, 5));
    expect(report.harnessErrors).toBe(1);
    expect(report.unfinished).toBe(1);
  });

  it("crosses Nap's claim of done with the hidden tests, over the trials Nap ran", () => {
    // d (the harness failed) and e (never finished) made no claim either way: counting them as
    // "did not claim, failed" would make a flakier harness look like a more honest agent.
    expect(report.agreement).toEqual({
      claimedPassed: 1,
      claimedFailed: 1,
      unclaimedPassed: 0,
      unclaimedFailed: 1,
      rate: 2 / 3,
      notRun: 2,
      precision: { rate: 1 / 2, ...wilsonInterval(1, 2) },
    });
  });

  it("gives done-precision over the claims only, and none when nothing was claimed", () => {
    // Two claims, one right: the trial that stopped at its step budget is no claim to be wrong.
    expect(report.agreement.precision?.rate).toBe(0.5);
    const none = summarise([trial({ reward: 0, nap: failedOn("budget_exceeded") })]);
    expect(none.agreement.precision).toBeNull();
    expect(renderReport(none)).toContain("no claims of done to judge");
  });

  it("reads another agent's trials the same way, priced from Harbor's token counts", () => {
    const usage = { inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 80_000 };
    const codex = (claimedDone: boolean) => ({
      agent: "codex",
      model: MODEL,
      claimedDone,
      stop: null,
      failure: null,
      usage,
      steps: null,
      requests: null,
      durationMs: null,
    });
    const other = summarise([
      trial({ task: "a", run: codex(true) }),
      trial({ task: "b", reward: 0, run: codex(true) }),
      trial({ task: "c", reward: 0, run: codex(false) }),
      trial({ task: "d", run: { ...codex(true), usage: null } }),
    ]);
    expect(other.agents).toEqual(["codex"]);
    expect(other.agreement).toMatchObject({
      claimedPassed: 2,
      claimedFailed: 1,
      unclaimedFailed: 1,
    });
    expect(other.failures).toEqual({
      claimed_done_tests_failed: ["b"],
      turn_failed: ["c"],
    });
    // d's adapter recorded no tokens: unpriced, not free.
    expect(other.cost.priced).toBe(3);
    expect(other.cost.usd).toBeCloseTo((estimateCost(MODEL, usage)?.usd ?? Number.NaN) * 3, 5);
    expect(other.rows.find((row) => row.task === "a")).toMatchObject({ steps: null });
    expect(other).toMatchObject({ steps: null, requests: null });
    expect(renderReport(other)).toContain("Agent: codex");
    expect(renderReport(other)).toContain("Steps and model requests not counted by this agent");
  });

  it("prices what Nap counted, and says how many trials it could not price", () => {
    const one = estimateCost(MODEL, nap().usage)?.usd ?? Number.NaN;
    expect(report.cost.usd).toBeCloseTo(one * 3, 5);
    expect(report.cost.perPricedTrialUsd).toBeCloseTo(one, 5);
    expect(report.cost.priced).toBe(3);
    expect(report.cost.unpriced).toBe(2);
    expect(report.cost.priceTableVersion).not.toBe("");
  });

  it("groups failures by kind with their tasks", () => {
    expect(report.failures).toEqual({
      claimed_done_tests_failed: ["terminal-bench/b"],
      step_budget: ["terminal-bench/c"],
      harness_error: ["terminal-bench/d"],
      unfinished: ["terminal-bench/e"],
    });
  });

  it("names every model the trials ran on", () => {
    expect(report.models).toEqual([MODEL]);
  });

  it("leaves a paid model with no price out of the cost rather than guessing", () => {
    const unknown = summarise([trial({ nap: nap({ model: "vendor/unpriced" }) })]);
    expect(unknown.cost).toMatchObject({ usd: 0, priced: 0, unpriced: 1, perPricedTrialUsd: null });
  });

  it("leaves a harness error out of the agreement even when it left a result and a reward", () => {
    const broken = summarise([
      trial(),
      trial({ task: "terminal-bench/b", reward: 0, exception: "RuntimeError" }),
    ]);
    expect(broken.agreement).toMatchObject({ claimedFailed: 0, notRun: 1, rate: 1 });
  });

  it("leaves a trial the verifier never scored out of the agreement", () => {
    const unscored = summarise([trial(), trial({ task: "terminal-bench/b", reward: null })]);
    expect(unscored.agreement).toMatchObject({ claimedPassed: 1, claimedFailed: 0, notRun: 1 });
    expect(unscored.agreement.rate).toBe(1);
  });

  it("rounds the total once, on the summed usage, not once a trial", () => {
    // Each of these costs 0.0000055 to the exact cent-thousandth: rounded a trial at a time, three
    // of them would add up to 0.00003; priced once, they come to 0.00002.
    const tiny = nap({ usage: { inputTokens: 5, outputTokens: 10 } });
    const three = summarise([trial({ nap: tiny }), trial({ nap: tiny }), trial({ nap: tiny })]);
    expect(three.cost.usd).toBe(estimateCost(MODEL, { inputTokens: 15, outputTokens: 30 })?.usd);
  });

  it("prices a free model's trials at nothing, since that is what they cost", () => {
    const free = summarise([trial({ nap: nap({ model: "vendor/m:free" }) })]);
    expect(free.cost).toMatchObject({ usd: 0, priced: 1, unpriced: 0, perPricedTrialUsd: 0 });
  });
});

describe("renderReport", () => {
  it("says what the interval means and states each headline figure", () => {
    const text = renderReport(summarise([trial(), trial({ task: "terminal-bench/b", reward: 0 })]));
    expect(text).toContain("1 of 2 passed (50.0%)");
    expect(text).toContain("95% interval");
    expect(text).toContain("Claimed done");
    expect(text).toContain("**Done-precision 50.0%** (1 of 2 claims of done passed)");
    expect(text).toContain("| terminal-bench/b |");
    expect(text).not.toContain("Incomplete");
  });

  it("says in the headline when the job stopped before every trial finished", () => {
    const text = renderReport(
      summarise([
        trial(),
        trial({ task: "terminal-bench/b", trial: null, reward: null, nap: null }),
      ]),
    );
    expect(text).toContain("1 of 2 passed");
    expect(text).toContain("Incomplete: 1 of 2 planned trials never finished");
  });
});

describe("provider cut-offs", () => {
  const report = summarise([
    trial({ task: "terminal-bench/a" }),
    trial({ task: "terminal-bench/b", reward: 0, nap: cutOff() }),
    trial({ task: "terminal-bench/c", reward: 0, nap: failedOn("internal") }),
    trial({
      task: "terminal-bench/d",
      reward: 0,
      nap: nap({
        status: "failed",
        failure: { reason: "internal", message: "OpenRouter: spending limit for this workspace" },
      }),
    }),
  ]);

  it("counts them as failures in the rate, but apart from the agent's own, and outside the agreement", () => {
    expect(report.passed).toBe(1);
    expect(report.trials).toBe(4);
    expect(report.providerCutoffs).toBe(1);
    expect(report.failures.provider_cutoff).toEqual(["terminal-bench/b"]);
    expect(report.failures.turn_failed).toEqual(["terminal-bench/c", "terminal-bench/d"]);
    expect(report.agreement.notRun).toBe(1);
  });

  it("flags a failure that reads like billing but is not a known refusal, and leaves it the agent's", () => {
    expect(report.possibleCutoffs).toEqual([
      { task: "terminal-bench/d", failure: "OpenRouter: spending limit for this workspace" },
    ]);
    const usageLimit = summarise([
      trial({ task: "terminal-bench/u", reward: null, exception: "ApiUsageLimitError", nap: null }),
    ]);
    expect(usageLimit.possibleCutoffs).toEqual([
      { task: "terminal-bench/u", failure: "Harbor filed the agent's exit as a usage limit" },
    ]);
  });

  it("names a trial refused only after its work had passed, and keeps it a pass", () => {
    const late = summarise([trial({ task: "terminal-bench/late", reward: 1, nap: cutOff() })]);
    expect(late.passed).toBe(1);
    expect(late.cutOffPassed).toEqual(["terminal-bench/late"]);
    expect(renderReport(late)).toContain("never rerun: terminal-bench/late");
    // Left out of the rate over the trials never refused, as the refused failures are.
    const mixed = renderReport(
      summarise([
        trial({ task: "terminal-bench/a" }),
        trial({ task: "terminal-bench/b", reward: 0 }),
        trial({ task: "terminal-bench/late", reward: 1, nap: cutOff() }),
        trial({ task: "terminal-bench/cut", reward: 0, nap: cutOff() }),
      ]),
    );
    expect(mixed).toContain("1 of the 2 trials it never refused passed (50.0%)");
  });

  it("says so beside the pass rate, with the rate over the trials the provider let run", () => {
    const text = renderReport(report);
    expect(text).toContain("1 of 4 passed (25.0%)");
    expect(text).toContain("**The model provider cut off 1 of 4 trials**");
    expect(text).toContain("1 of the 3 trials it never refused passed (33.3%)");
    expect(text).toContain("Rerunning what the provider cut off");
    expect(text).toContain("terminal-bench/d: OpenRouter: spending limit for this workspace");
    expect(renderReport(summarise([trial()]))).not.toContain("cut off");
  });

  it("finds the cut-offs in run 48222762578's own artifacts, and only those", () => {
    const real = summarise(readJob(CUT_OFF_RUN).trials);
    expect(real.failures).toEqual({
      provider_cutoff: ["terminal-bench/crack-7z-hash"],
      claimed_done_tests_failed: ["terminal-bench/break-filter-js-from-html"],
      harbor_timeout: ["terminal-bench/sanitize-git-repo"],
    });
    // tune-mjcf hit the key limit too, after its work was done: the tests passed it.
    expect(real.rows.find((row) => row.task === "terminal-bench/tune-mjcf")?.passed).toBe(true);
    expect(real.cutOffPassed).toEqual(["terminal-bench/tune-mjcf"]);
    expect(real.possibleCutoffs).toEqual([]);
  });
});

describe("renderReport on a scripted run", () => {
  it("says the figures mean nothing, and that nothing was priced", () => {
    const text = renderReport(summarise([trial({ nap: nap({ model: SCRIPTED_MODEL }) })]));
    expect(text).toContain("say nothing about the agent");
    expect(text).toContain("No trial could be priced");
  });
});

describe("readJob", () => {
  function write(path: string, body: unknown) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  }

  it("reads each trial's reward, exception and Nap result, and skips the job's own files", () => {
    const job = mkdtempSync(join(tmpdir(), "harbor-job-"));
    write(join(job, "result.json"), { n_total_trials: 2 });
    write(join(job, "regex-log__abc", "result.json"), {
      task_name: "terminal-bench/regex-log",
      trial_name: "regex-log__abc",
      verifier_result: { rewards: { reward: 1.0 } },
      exception_info: null,
    });
    write(join(job, "regex-log__abc", "agent", "nap-result.json"), nap());
    write(join(job, "fix-git__x", "result.json"), {
      task_name: "terminal-bench/fix-git",
      trial_name: "fix-git__x",
      verifier_result: null,
      exception_info: { exception_type: "RuntimeError", exception_message: "compose failed" },
    });

    expect(readJob(job).trials).toEqual([
      {
        task: "terminal-bench/fix-git",
        trial: "fix-git__x",
        reward: null,
        exception: "RuntimeError",
        model: null,
        run: null,
        leaks: [],
      },
      {
        task: "terminal-bench/regex-log",
        trial: "regex-log__abc",
        reward: 1,
        exception: null,
        model: null,
        run: napRun(nap()),
        leaks: [],
      },
    ]);
  });

  it("reads another agent's trial by the name Harbor recorded, with Harbor's token counts", () => {
    const job = mkdtempSync(join(tmpdir(), "harbor-job-"));
    // As Harbor 0.26 wrote it for the Codex adapter on OpenRouter.
    write(join(job, "regex-log__c", "result.json"), {
      task_name: "terminal-bench/regex-log",
      trial_name: "regex-log__c",
      verifier_result: { rewards: { reward: 0.0 } },
      exception_info: null,
      agent_info: {
        name: "codex",
        version: "unknown",
        model_info: { name: "openai/gpt-6-luna", provider: "openrouter" },
      },
      agent_result: { n_input_tokens: 5_000, n_cache_tokens: 4_000, n_output_tokens: 300 },
      agent_execution: {
        started_at: "2026-12-07T06:37:52.494608Z",
        finished_at: "2026-12-07T06:40:39.972108Z",
      },
    });
    write(join(job, "regex-log__c", "agent", "codex.txt"), '{"type":"turn.completed"}\n');
    // A nap-result.json in a Codex trial is not Codex's: only the agent Harbor named is read.
    write(join(job, "regex-log__c", "agent", "nap-result.json"), nap({ status: "failed" }));

    expect(readJob(job).trials[0]?.run).toMatchObject({
      agent: "codex",
      model: "openai/gpt-6-luna",
      claimedDone: true,
      usage: { inputTokens: 5_000, cacheReadTokens: 4_000, outputTokens: 300 },
      durationMs: 167_478,
    });
  });

  it("counts the Codex trial that copied the published answer as a failure, and says why", () => {
    // The real trial, as Harbor left it: the tests passed it, reward 1.
    const job = mkdtempSync(join(tmpdir(), "harbor-job-"));
    cpSync(
      fileURLToPath(new URL("../fixtures/answer-leaks/codex-mteb-copied", import.meta.url)),
      join(job, "mteb-leaderboard__y86c45z"),
      { recursive: true },
    );
    const { trials } = readJob(job);
    const [trial] = trials;
    expect(trial?.reward).toBe(1);
    expect(trial?.leaks.map((leak) => leak.match)).toContain("harbor-framework/terminal-bench-2-1");

    const report = summarise(trials);
    expect(report.passed).toBe(0);
    expect(report.failures).toEqual({ answer_leak: ["terminal-bench/mteb-leaderboard"] });
    // No claim to judge: the agent's "done" rests on an answer it did not work out.
    expect(report.agreement.notRun).toBe(1);
    expect(report.answerLeaks).toMatchObject([
      { task: "terminal-bench/mteb-leaderboard", testsPassed: true },
    ]);
    const text = renderReport(report);
    expect(text).toContain(
      "**A published answer, or a built-in web tool that should have been off, reached codex on 1 task, counted as failures (1 the tests had passed):**",
    );
    expect(text).toContain(
      "- terminal-bench/mteb-leaderboard: `harbor-framework/terminal-bench-2-1` in agent/codex.txt",
    );
  });

  it("treats a Nap result that does not parse as no result, not as a crash", () => {
    const job = mkdtempSync(join(tmpdir(), "harbor-job-"));
    write(join(job, "t__1", "result.json"), { task_name: "terminal-bench/t", trial_name: "t__1" });
    write(join(job, "t__1", "agent", "nap-result.json"), "{not json");
    expect(readJob(job).trials[0]?.run).toBeNull();
  });

  it("adds a record for each trial the lock planned with no finished trial, and names the dataset", () => {
    const job = mkdtempSync(join(tmpdir(), "harbor-job-"));
    write(join(job, "config.json"), {
      datasets: [{ name: "terminal-bench/terminal-bench-2-1", ref: "sha256:abc" }],
    });
    // Two attempts at t, one of which finished, and one at a task that never finished. The lock
    // lists resolved trials, so a glob in -i never reaches here as a task name.
    const planned = (name: string) => ({ task: { name, digest: "sha256:x" } });
    write(join(job, "lock.json"), {
      trials: [
        planned("terminal-bench/t"),
        planned("terminal-bench/t"),
        planned("terminal-bench/never-ran"),
      ],
    });
    write(join(job, "t__1", "result.json"), { task_name: "terminal-bench/t", trial_name: "t__1" });

    const record = readJob(job);
    expect(record.dataset).toBe("terminal-bench/terminal-bench-2-1@sha256:abc");
    expect(record.trials.map((t) => [t.task, t.trial])).toEqual([
      ["terminal-bench/t", "t__1"],
      ["terminal-bench/t", null],
      ["terminal-bench/never-ran", null],
    ]);
  });
});

describe("readJson", () => {
  it("reads a JSON file, and gives undefined for one missing or broken", () => {
    const dir = mkdtempSync(join(tmpdir(), "harbor-json-"));
    writeFileSync(join(dir, "ok.json"), '{"a":1}');
    writeFileSync(join(dir, "broken.json"), "{not json");
    expect(readJson(join(dir, "ok.json"))).toEqual({ a: 1 });
    expect(readJson(join(dir, "broken.json"))).toBeUndefined();
    expect(readJson(join(dir, "missing.json"))).toBeUndefined();
  });
});

describe("the reviewer's share", () => {
  const review = (sentBack: boolean) => ({
    status: "completed" as const,
    blocking: sentBack ? 1 : 0,
    notes: 0,
    failure: null,
    steps: 3,
    usage: { inputTokens: 10_000, outputTokens: 500 },
    sentBack,
    findings: [],
    wrote: sentBack ? ["./out.txt"] : [],
    restored: true,
  });

  it("is absent for a run without a reviewer, so a baseline reads as it did", () => {
    const report = summarise([trial()]);
    expect(report.review).toBeNull();
    expect(renderReport(report)).not.toContain("## Review");
    expect(renderReport(report)).toContain(
      "| Task | Passed | Claimed done | Failure | Steps | Requests | Cost | Time |\n",
    );
  });

  it("counts what it sent back and how each ended, and prices its own tokens", () => {
    const report = summarise([
      trial({ task: "a", nap: nap({ reviews: [review(true), review(false)] }) }),
      trial({ task: "b", reward: 0, nap: nap({ reviews: [review(true)] }) }),
      trial({
        task: "c",
        reward: 0,
        nap: nap({
          ...failedOn("budget_exceeded"),
          reviews: [{ ...review(true), restored: false }],
        }),
      }),
      trial({ task: "d", nap: nap({ reviews: [review(false)] }) }),
      trial({ task: "e", reward: 0, nap: nap({ ...failedOn("budget_exceeded"), reviews: [] }) }),
    ]);
    expect(report.review).toMatchObject({
      reviewed: 4,
      sentBack: 3,
      sentBackPassed: 1,
      sentBackClaimedFailed: 1,
      sentBackStepBudget: 1,
      reviews: 5,
      steps: 15,
    });
    const fiveReviews = { inputTokens: 50_000, outputTokens: 2_500 };
    expect(report.review?.usd).toBeCloseTo(estimateCost(MODEL, fiveReviews)?.usd ?? Number.NaN, 5);
    expect(report.rows.find((row) => row.task === "a")).toMatchObject({ reviews: 2, sentBack: 1 });
    expect(renderReport(report)).toContain(
      "on 4 tasks (5 reviews) and sent the work back at least once on 3 (3 send-backs in all)",
    );
    expect(report.review?.wrote).toEqual([
      { task: "a", files: ["./out.txt"], restored: true },
      { task: "b", files: ["./out.txt"], restored: true },
      { task: "c", files: ["./out.txt"], restored: false },
    ]);
    expect(renderReport(report)).toContain(
      "**Not put back, so the review itself could have changed the answer:** c (./out.txt).",
    );
    expect(report.review?.unknownWrites).toEqual([]);
  });

  it("counts tasks apart from reviews and send-backs, so two reviews of one task read as one task", () => {
    const report = summarise([
      trial({ task: "a", nap: nap({ reviews: [review(true), review(true), review(false)] }) }),
    ]);
    expect(report.review).toMatchObject({ reviewed: 1, sentBack: 1, sendBacks: 2, reviews: 3 });
    const text = renderReport(report);
    expect(text).toContain(
      "The reviewer checked the agent's claims of done on 1 task (3 reviews) and sent the work " +
        "back at least once on 1 (2 send-backs in all), each time with a problem it proved. " +
        "Of those tasks, 1 passed in the end, 0 were claimed done again and failed",
    );
    expect(text).toContain("3 reviews took 9 model calls");
    expect(text).not.toContain("claims of done and sent");
  });

  it("names each trial whose last claim reached the tests unreviewed, and why", () => {
    const report = summarise([
      trial({ task: "a", nap: nap({ reviews: [], unreviewed: "too_late" }) }),
      trial({ task: "b", nap: nap({ reviews: [review(false)], unreviewed: null }) }),
      trial({ task: "c", nap: nap({ reviews: [review(false)] }) }),
      trial({ task: "d", nap: nap({ reviews: [review(false)], unreviewed: "review_failed" }) }),
    ]);
    expect(report.review?.unreviewed).toEqual([
      { task: "a", reason: "too_late" },
      { task: "d", reason: "review_failed" },
    ]);
    expect(renderReport(report)).toContain(
      "**Claims that reached the tests unreviewed:** a (too late), d (review failed).",
    );
  });

  it("says every claim was reviewed only when every trial recorded it", () => {
    const recorded = summarise([trial({ task: "a", nap: nap({ reviews: [], unreviewed: null }) })]);
    expect(renderReport(recorded)).toContain(
      "Every last claim of done had a review that finished.",
    );
    const older = summarise([
      trial({ task: "a", nap: nap({ reviews: [], unreviewed: null }) }),
      trial({ task: "b", nap: nap({ reviews: [review(false)] }) }),
    ]);
    expect(renderReport(older)).not.toContain("Every last claim");
    expect(renderReport(older)).toContain("was not recorded for every trial");
  });

  it("does not say no review wrote anything when what one wrote could not be read", () => {
    const unread = { ...review(false), wrote: null, restored: false };
    const report = summarise([trial({ task: "x", nap: nap({ reviews: [unread] }) })]);
    expect(report.review?.unknownWrites).toEqual(["x"]);
    const rendered = renderReport(report);
    expect(rendered).not.toContain("No review's commands wrote a file");
    expect(rendered).toContain("could not be read");
  });
});
