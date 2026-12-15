/**
 * What a Terminal-Bench job under Harbor found, read back out of its job directory.
 *
 * Harbor's own summary is a mean reward. A baseline needs more than that to be read honestly: the
 * uncertainty of a rate measured on a few dozen tasks, what the agent said about its own work next
 * to what the hidden tests said, what the run cost, and why the failures failed. See
 * harbor/README.md, "Scoring a task set", for how a job is run and this is produced.
 *
 * The agent is Nap's or another harness Harbor ships (`harbor-agents.ts` reads each). **Its
 * claim** is its run's own ending: it stopped of its own accord and handed back, which for Nap is
 * the turn completing; every other ending (the step budget, the model unreachable, Harbor giving
 * up on the trial) is the agent not claiming it. Nothing reads the agent's prose: a run that
 * hands back saying it could not do the task still counts as a claim, which makes the claim
 * generous and any agreement it earns an upper bound.
 *
 * **A provider cut-off** (`harbor-agents.ts`) is a failure that is nobody's: the model provider
 * refused the calls on billing grounds. It still counts in the pass rate, as a harness error does,
 * so a cut-short run never reports a rate over fewer tasks than it set out to run, but it is
 * counted apart, and `harbor-combine.ts` can replace exactly those trials with a rerun's.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isFreeModel } from "@nap/shared/model-capabilities";
import { estimateCost, PRICE_TABLE_VERSION } from "@nap/shared/pricing";
import { addUsage, type TokenUsage } from "@nap/shared/usage";
import { z } from "zod";
import { type AnswerLeak, findAnswerLeaks } from "./answer-leaks.ts";
import {
  type AgentRun,
  HarborAgentResultSchema,
  mentionsBilling,
  readAgentRun,
} from "./harbor-agents.ts";
import { SCRIPTED_MODEL } from "./harbor-task-args.ts";
import type { Unreviewed } from "./task-turn.ts";

/** One trial, reduced to what the report reads. */
export type TrialRecord = {
  task: string;
  /**
   * Harbor's name for the trial, or `null` for a task the job planned that has no finished trial:
   * Harbor writes a trial's result only when it ends, so a job stopped early (the workflow's time
   * limit, a cancel) leaves these. They count as failures, so a cut-short run cannot report a rate
   * over fewer tasks than it set out to run.
   */
  trial: string | null;
  /** The hidden tests' reward, 1 for a pass. `null` when the verifier never scored the trial. */
  reward: number | null;
  /** The exception Harbor recorded for the trial, by type, or `null`. */
  exception: string | null;
  /**
   * The model Harbor recorded giving the agent, or `null` for a trial that never finished or a
   * job too old to say. Known even when the agent left nothing readable.
   */
  model: string | null;
  /** What the agent left, or `null` when it left nothing readable. */
  run: AgentRun | null;
  /**
   * Where the task's published answer showed up in what the agent left (`answer-leaks.ts`). Any
   * at all and the trial counts as a failure, whatever the tests said.
   */
  leaks: readonly AnswerLeak[];
};

/**
 * Why a trial did not pass, as one of a few kinds a reader can act on.
 *
 * Ordered by what decides it: Harbor's own exception first, because when Harbor times a trial
 * out the agent is cancelled and its own ending says only that.
 */
export const FAILURE_KINDS = {
  unfinished: "The job stopped before the trial finished",
  answer_leak: "The task's published answer reached the agent, so its result does not count",
  harbor_timeout: "Harbor's time limit for the task ran out",
  provider_cutoff:
    "The model provider refused the calls on billing grounds, a key's limit or no credit (no fault of the agent)",
  harness_error: "The harness failed before or around the agent (no fault of the agent)",
  step_budget: "The agent's step or token budget ran out",
  context_full: "The agent's context stayed full after compaction",
  model_unavailable: "The model could not be reached",
  claimed_done_tests_failed: "The agent claimed done; the hidden tests failed",
  turn_failed: "The agent stopped without claiming done, for another reason",
  no_agent_result: "The agent left no result, or one this report could not read",
  not_scored: "The verifier gave no reward",
} as const;
export type FailureKind = keyof typeof FAILURE_KINDS;

export function failureKind(trial: TrialRecord): FailureKind | null {
  if (trial.trial === null) return "unfinished";
  if (tainted(trial)) return "answer_leak";
  if (testsPassed(trial)) return null;
  if (trial.exception === "AgentTimeoutError") return "harbor_timeout";
  if (cutOffByProvider(trial)) return "provider_cutoff";
  if (trial.exception !== null) return "harness_error";
  if (trial.reward === null) return "not_scored";
  if (trial.run === null) return "no_agent_result";
  if (trial.run.claimedDone) return "claimed_done_tests_failed";
  return trial.run.stop ?? "turn_failed";
}

/**
 * The provider refused the agent's calls on billing grounds, as the agent's own harness recorded
 * it (`harbor-agents.ts`). Harbor's `ApiUsageLimitError` is not enough: Harbor files rate limits
 * and plan windows under it too, so such a trial stays a harness error and is flagged for a person
 * instead. Harbor's exception message is never read: for Claude Code it holds model text too.
 */
const cutOffByProvider = (trial: TrialRecord) => trial.run?.stop === "provider_cutoff";

/** Failed trials that may have been a cut-off this report cannot confirm, with why. */
function possibleCutoffs(trials: readonly TrialRecord[]): BenchmarkReport["possibleCutoffs"] {
  return trials.flatMap((trial) => {
    const kind = failureKind(trial);
    if (kind === null || kind === "provider_cutoff") return [];
    if (trial.exception === "ApiUsageLimitError")
      return [{ task: trial.task, failure: "Harbor filed the agent's exit as a usage limit" }];
    const failure = trial.run?.failure ?? null;
    return failure !== null && mentionsBilling(failure) ? [{ task: trial.task, failure }] : [];
  });
}

/**
 * The 95% Wilson score interval for a pass rate.
 *
 * Wilson rather than the textbook normal interval, which runs below zero and above one at the
 * rates a hard benchmark produces, and collapses to nothing at 0 of n.
 */
export function wilsonInterval(passed: number, n: number, z = 1.96): { low: number; high: number } {
  if (n === 0) return { low: 0, high: 1 };
  const p = passed / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export type BenchmarkReport = {
  /** Harbor's name of each agent the trials ran: `nap`, `codex`, `claude-code`. */
  agents: string[];
  models: string[];
  /** The dataset and its content ref, as Harbor resolved them, when the job recorded them. */
  dataset: string | null;
  /** The run and rerun this report combines (`harbor-combine.ts`), or `null` for one run. */
  combined: CombinedRuns | null;
  trials: number;
  passed: number;
  passRate: number;
  interval: { low: number; high: number };
  harnessErrors: number;
  /** Trials the model provider cut off (`provider_cutoff`); counted as failures above. */
  providerCutoffs: number;
  /**
   * Trials the provider refused too, but only after the work was done: the tests passed them, so
   * they are passes, and a combine never replaces them.
   */
  cutOffPassed: string[];
  /**
   * Failed trials whose harness's failure reads like billing without being a known refusal: left
   * as the agent's failures, and named for a person to check.
   */
  possibleCutoffs: Array<{ task: string; failure: string }>;
  /** Planned trials the job never finished; counted as failures above. */
  unfinished: number;
  agreement: {
    claimedPassed: number;
    claimedFailed: number;
    unclaimedPassed: number;
    unclaimedFailed: number;
    /**
     * Of the trials the agent ran, those where the claim and the tests agreed. A trial the harness
     * lost or never finished is left out: the agent made no claim there to agree or disagree, and
     * counting it as "did not claim, failed" would raise the agreement the flakier the harness got.
     */
    rate: number;
    /**
     * Done-precision: of the agent's claims of done, the share the hidden tests agreed with, and its
     * 95% Wilson interval; `null` when it claimed nothing. The figure a user of the agent lives
     * with: how far "done" can be trusted without checking.
     */
    precision: { rate: number; low: number; high: number } | null;
    /** Trials left out of the table above for that reason. */
    notRun: number;
  };
  cost: {
    usd: number;
    /** Mean over the trials that could be priced; `null` when none could. */
    perPricedTrialUsd: number | null;
    priced: number;
    unpriced: number;
    priceTableVersion: string;
  };
  usage: TokenUsage;
  requests: number | null;
  /**
   * The agent's steps, and its model requests below; `null` when no trial's agent counted them,
   * which only Nap does. A reviewer's steps are under `review`, never here.
   */
  steps: number | null;
  /**
   * What the reviewer did, when the run had one (ADR-0036); `null` for a run without, such as the
   * baseline. Its tokens and cost are already inside `usage` and `cost`, and are its share of them.
   */
  review: {
    /** Trials whose claim was reviewed at least once. */
    reviewed: number;
    /** Trials the reviewer sent back at least once, and how each ended. */
    sentBack: number;
    /** Reviews that sent the agent back, across every trial: a trial can be sent back twice. */
    sendBacks: number;
    sentBackPassed: number;
    sentBackClaimedFailed: number;
    sentBackStepBudget: number;
    /**
     * Each trial in which a review's commands wrote files to the task's directory, with the files,
     * and whether every such review's writes were put back. One that was not is where a review
     * could have changed the answer itself rather than through the agent (ADR-0036 D5).
     */
    wrote: Array<{ task: string; files: string[]; restored: boolean }>;
    /**
     * Trials with a review whose writes could not be read (its start was never marked, or the
     * listing failed), so nothing was put back and nothing is known about what it wrote.
     */
    unknownWrites: string[];
    /**
     * Each trial whose last claim of done reached the tests without a review that finished, and
     * why (`UnreviewedSchema`). Absent from results written before it was recorded.
     */
    unreviewed: Array<{ task: string; reason: Unreviewed }>;
    /** Whether every trial with a reviewer recorded `unreviewed`, so an empty list means none. */
    unreviewedRecorded: boolean;
    reviews: number;
    steps: number;
    usage: TokenUsage;
    usd: number;
  } | null;
  failures: Partial<Record<FailureKind, string[]>>;
  /**
   * Each trial where the task's published answer reached the agent, counted as a failure above,
   * with whether the tests had passed it and where the answer showed up.
   */
  answerLeaks: Array<{ task: string; testsPassed: boolean; leaks: readonly AnswerLeak[] }>;
  rows: Array<{
    task: string;
    passed: boolean;
    claimedDone: boolean;
    kind: FailureKind | null;
    steps: number | null;
    requests: number | null;
    usage: TokenUsage | null;
    usd: number | null;
    durationMs: number | null;
    /** Reviews of the trial, and how many sent it back; `null` when the run had no reviewer. */
    reviews: number | null;
    sentBack: number | null;
  }>;
};

const tainted = (trial: TrialRecord) => trial.leaks.length > 0;
const testsPassed = (trial: TrialRecord) => trial.reward !== null && trial.reward >= 1;
/**
 * A trial with no failure kind: the tests passed it, and nothing (an answer that reached the
 * agent, say) disqualifies that. One rule, so the pass count and the failures never disagree.
 */
export const passedTrial = (trial: TrialRecord) => failureKind(trial) === null;
/**
 * The model a trial ran: the agent's own record first (a scripted Nap run names its scripted
 * model), Harbor's without its routing prefix when the agent left nothing readable.
 */
export const trialModel = (trial: TrialRecord): string | null =>
  trial.run?.model ?? trial.model?.replace(/^openrouter\//, "") ?? null;
/** Kinds where the agent's claim was never judged by the tests, so there is nothing to agree. */
const NOT_JUDGED: ReadonlySet<FailureKind> = new Set([
  "harness_error",
  "provider_cutoff",
  "unfinished",
  "answer_leak",
]);
const claimedDone = (trial: TrialRecord) => trial.run?.claimedDone === true;

/** What a trial cost: nothing on a free model, the price table's estimate otherwise. */
function trialCost(run: AgentRun | null): number | null {
  if (run === null) return null;
  if (isFreeModel(run.model)) return 0;
  if (run.usage === null) return null;
  return estimateCost(run.model, run.usage)?.usd ?? null;
}

export function summarise(
  trials: readonly TrialRecord[],
  dataset: string | null = null,
  combined: CombinedRuns | null = null,
): BenchmarkReport {
  const sorted = [...trials].sort((a, b) => a.task.localeCompare(b.task));
  const rows = sorted.map((trial) => {
    const kind = failureKind(trial);
    return {
      task: trial.task,
      passed: passedTrial(trial),
      claimedDone: claimedDone(trial),
      kind,
      // The agent ran and the tests judged it: only then is there a claim and a verdict to compare.
      ran: trial.run !== null && trial.reward !== null && !(kind !== null && NOT_JUDGED.has(kind)),
      steps: trial.run?.steps ?? null,
      requests: trial.run?.requests ?? null,
      usage: trial.run?.usage ?? null,
      usd: trialCost(trial.run),
      durationMs: trial.run?.durationMs ?? null,
      reviews: trial.run?.reviews?.length ?? null,
      sentBack: trial.run?.reviews?.filter((review) => review.sentBack).length ?? null,
    };
  });

  const count = (predicate: (row: (typeof rows)[number]) => boolean) =>
    rows.filter(predicate).length;
  const passed = count((row) => row.passed);
  const ran = count((row) => row.ran);
  const claimedPassed = count((row) => row.ran && row.claimedDone && row.passed);
  const claimedFailed = count((row) => row.ran && row.claimedDone && !row.passed);
  const claims = claimedPassed + claimedFailed;
  const unclaimedFailed = count((row) => row.ran && !row.claimedDone && !row.passed);

  const failures: Partial<Record<FailureKind, string[]>> = {};
  for (const row of rows) {
    if (row.kind === null) continue;
    failures[row.kind] = [...(failures[row.kind] ?? []), row.task];
  }

  const priced = count((row) => row.usd !== null);
  const results = sorted.flatMap((trial) => (trial.run === null ? [] : [trial.run]));
  // Priced once per model on the summed usage, not by adding each row's rounded figure, so the
  // total carries one rounding rather than one per trial.
  const usageByModel = new Map<string, TokenUsage>();
  for (const result of results)
    if (result.usage !== null && trialCost(result) !== null)
      usageByModel.set(
        result.model,
        addUsage(
          usageByModel.get(result.model) ?? { inputTokens: 0, outputTokens: 0 },
          result.usage,
        ),
      );
  const usd = [...usageByModel].reduce(
    (sum, [model, usage]) =>
      sum + (isFreeModel(model) ? 0 : (estimateCost(model, usage)?.usd ?? 0)),
    0,
  );

  return {
    agents: [...new Set(results.map((result) => result.agent))].sort(),
    models: [...new Set(results.map((result) => result.model))].sort(),
    dataset,
    combined,
    trials: rows.length,
    passed,
    passRate: rows.length === 0 ? 0 : passed / rows.length,
    interval: wilsonInterval(passed, rows.length),
    harnessErrors: count((row) => row.kind === "harness_error"),
    providerCutoffs: count((row) => row.kind === "provider_cutoff"),
    cutOffPassed: sorted.filter((t) => cutOffByProvider(t) && passedTrial(t)).map((t) => t.task),
    possibleCutoffs: possibleCutoffs(sorted),
    unfinished: count((row) => row.kind === "unfinished"),
    agreement: {
      claimedPassed,
      claimedFailed,
      unclaimedPassed: count((row) => row.ran && !row.claimedDone && row.passed),
      unclaimedFailed,
      rate: ran === 0 ? 0 : (claimedPassed + unclaimedFailed) / ran,
      notRun: rows.length - ran,
      precision:
        claims === 0
          ? null
          : { rate: claimedPassed / claims, ...wilsonInterval(claimedPassed, claims) },
    },
    cost: {
      usd: round(usd),
      perPricedTrialUsd: priced === 0 ? null : round(usd / priced),
      priced,
      unpriced: rows.length - priced,
      priceTableVersion: PRICE_TABLE_VERSION,
    },
    usage: results.reduce(
      (total, result) => (result.usage === null ? total : addUsage(total, result.usage)),
      { inputTokens: 0, outputTokens: 0 },
    ),
    requests: sumCounted(results.map((result) => result.requests)),
    steps: sumCounted(results.map((result) => result.steps)),
    review: reviewSummary(sorted),
    failures,
    answerLeaks: sorted.filter(tainted).map((trial) => ({
      task: trial.task,
      testsPassed: testsPassed(trial),
      leaks: trial.leaks,
    })),
    rows: rows.map(({ ran: _ran, ...row }) => row),
  };
}

/** The sum of what was counted, or `null` when nothing was, so "not counted" never reads as zero. */
function sumCounted(counts: readonly (number | null)[]): number | null {
  const counted = counts.filter((count) => count !== null);
  return counted.length === 0 ? null : counted.reduce((total, count) => total + count, 0);
}

/** The reviewer's share of a run, or `null` when no trial in it had a reviewer. */
function reviewSummary(trials: readonly TrialRecord[]): BenchmarkReport["review"] {
  const withReviewer = trials.filter((trial) => trial.run?.reviews !== undefined);
  if (withReviewer.length === 0) return null;
  const sentBack = withReviewer.filter((trial) =>
    trial.run?.reviews?.some((review) => review.sentBack),
  );
  const all = withReviewer.flatMap((trial) => trial.run?.reviews ?? []);
  const usage = all.reduce((total, review) => addUsage(total, review.usage), {
    inputTokens: 0,
    outputTokens: 0,
  });
  const usd = withReviewer.reduce((sum, trial) => {
    const run = trial.run;
    if (run === null || isFreeModel(run.model)) return sum;
    const spent = (run.reviews ?? []).reduce((total, review) => addUsage(total, review.usage), {
      inputTokens: 0,
      outputTokens: 0,
    });
    return sum + (estimateCost(run.model, spent)?.usd ?? 0);
  }, 0);
  return {
    reviewed: withReviewer.filter((trial) => (trial.run?.reviews?.length ?? 0) > 0).length,
    sentBack: sentBack.length,
    sendBacks: all.filter((review) => review.sentBack).length,
    sentBackPassed: sentBack.filter(passedTrial).length,
    sentBackClaimedFailed: sentBack.filter(
      (trial) => failureKind(trial) === "claimed_done_tests_failed",
    ).length,
    sentBackStepBudget: sentBack.filter((trial) => failureKind(trial) === "step_budget").length,
    wrote: withReviewer.flatMap((trial) => {
      const writing = (trial.run?.reviews ?? []).filter(
        (review) => (review.wrote ?? []).length > 0,
      );
      const files = [...new Set(writing.flatMap((review) => review.wrote ?? []))];
      const restored = writing.every((review) => review.restored);
      return files.length === 0 ? [] : [{ task: trial.task, files, restored }];
    }),
    unknownWrites: withReviewer
      .filter((trial) => (trial.run?.reviews ?? []).some((review) => review.wrote === null))
      .map((trial) => trial.task),
    unreviewed: withReviewer.flatMap((trial) => {
      const reason = trial.run?.unreviewed;
      return reason === undefined || reason === null ? [] : [{ task: trial.task, reason }];
    }),
    unreviewedRecorded: withReviewer.every((trial) => trial.run?.unreviewed !== undefined),
    reviews: all.length,
    steps: all.reduce((total, review) => total + review.steps, 0),
    usage,
    usd: round(usd),
  };
}

/** The same five places `estimateCost` keeps: a benchmark task costs fractions of a cent. */
function round(usd: number): number {
  return Math.round(usd * 100_000) / 100_000;
}

/**
 * The trials where the published answer reached the agent, and where it showed up, so a reader can
 * check the flag rather than take it on trust. Nothing when there were none.
 */
export function renderAnswerLeaks(
  agent: string,
  answerLeaks: BenchmarkReport["answerLeaks"],
): string[] {
  if (answerLeaks.length === 0) return [];
  const passed = answerLeaks.filter((entry) => entry.testsPassed).length;
  return [
    `**A published answer, or a built-in web tool that should have been off, reached ${agent} ` +
      `on ${answerLeaks.length} ` +
      `${answerLeaks.length === 1 ? "task" : "tasks"}, counted as failures (${passed} the tests ` +
      "had passed):**",
    "",
    ...answerLeaks.map(
      ({ task, leaks }) =>
        `- ${task}: ${leaks.map((leak) => `\`${leak.match}\` in ${leak.file}`).join("; ")}`,
    ),
    "",
  ];
}

/**
 * The trials the provider cut off, beside the pass rate, so nobody reads them as the agent's, and
 * the failures that only might have been. Nothing when there were neither.
 */
function renderCutoffs(report: BenchmarkReport): string[] {
  const { providerCutoffs: cut, possibleCutoffs: possible, cutOffPassed, trials, passed } = report;
  // The rate over the trials the provider never refused: a refused trial the tests passed anyway
  // is left out too, so the refusals cannot tilt the rate either way.
  const ran = trials - cut - cutOffPassed.length;
  const ranPassed = passed - cutOffPassed.length;
  return [
    ...(cut === 0
      ? []
      : [
          `**The model provider cut off ${cut} of ${trials} trials**, refusing the calls on billing ` +
            "grounds (a key's spending limit, or no credit). They count as failures above but are " +
            `not the agent's: ${ranPassed} of the ${ran} trials it never refused passed ` +
            `(${percent(ran === 0 ? 0 : ranPassed / ran)}). A rerun of just those tasks can replace ` +
            'them: harbor/README.md, "Rerunning what the provider cut off".',
          "",
        ]),
    ...(cutOffPassed.length === 0
      ? []
      : [
          (cutOffPassed.length === 1
            ? "The provider refused one more trial, and the tests passed it anyway, so it counts " +
              "as a pass and is"
            : `The provider refused ${cutOffPassed.length} more trials, and the tests passed them ` +
              "anyway, so they count as passes and are") +
            ` never rerun: ${cutOffPassed.join(", ")}.`,
          "",
        ]),
    ...(possible.length === 0
      ? []
      : [
          "**Failures that mention billing but are not a refusal this report knows**, left as the " +
            "agent's; check each before rerunning it:",
          "",
          ...possible.map(({ task, failure }) => `- ${task}: ${failure}`),
          "",
        ]),
  ];
}

/** Which runs a combined report is made of, and every trial it took from the rerun. */
function renderCombined(combined: CombinedRuns): string[] {
  const link = ({ job, run }: z.infer<typeof RunRefSchema>) =>
    run === null ? job : `[run ${run.split("/").at(-1)}](${run})`;
  const list = (items: string[]) => (items.length === 0 ? "none" : items.join(", "));
  return [
    "## Combined from a rerun",
    "",
    `${link(combined.original)} (${combined.original.job}), with the trials the model provider ` +
      `cut off replaced by ${link(combined.rerun)} (${combined.rerun.job}). Only a cut-off is ` +
      "ever replaced; a trial that passed or failed on its own keeps its first result.",
    "",
    `- **Replaced** (${combined.replaced.length}): ${list(
      combined.replaced.map((r) => `${r.task} (${r.original} → ${r.rerun})`),
    )}`,
    `- **Cut off and not replaced** (${combined.notReplaced.length}): ${list(
      combined.notReplaced.map(
        (r) => `${r.task} (${r.why === "not_rerun" ? "not rerun" : "the rerun never finished it"})`,
      ),
    )}`,
    `- **Rerun but kept from the first run**, which was no cut-off (${combined.ignored.length}): ${list(
      combined.ignored.map((r) => `${r.task} (${r.original})`),
    )}`,
    "",
    "The cost above is the trials kept: what a replaced cut-off spent before the refusal is in the " +
      "first run's own report, under runs/original.",
    "",
  ];
}

const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
const dollars = (usd: number | null) => (usd === null ? "—" : `$${usd.toFixed(4)}`);

export function renderReport(report: BenchmarkReport): string {
  const { agreement, cost, interval } = report;
  const reviewed = report.review !== null;
  const lines = [
    "# Terminal-Bench report",
    "",
    `Agent: ${report.agents.join(", ") || "none recorded"}`,
    `Model: ${report.models.join(", ") || "none recorded"}`,
    ...(report.dataset === null ? [] : [`Dataset: ${report.dataset}`]),
    "",
    ...(report.combined === null ? [] : renderCombined(report.combined)),
    ...(report.models.includes(SCRIPTED_MODEL)
      ? ["**A wiring check on a scripted model: these figures say nothing about the agent.**", ""]
      : []),
    "## Pass rate",
    "",
    `**${report.passed} of ${report.trials} passed (${percent(report.passRate)})**, ` +
      `95% interval ${percent(interval.low)} to ${percent(interval.high)} (Wilson).`,
    "",
    ...(report.unfinished > 0
      ? [
          `**Incomplete: ${report.unfinished} of ${report.trials} planned trials never finished**, ` +
            "and count as failures here.",
          "",
        ]
      : []),
    ...renderCutoffs(report),
    ...renderAnswerLeaks(report.agents.join(", ") || "the agent", report.answerLeaks),
    "Every planned trial counts, a harness error, a provider cut-off or an unfinished trial as a " +
      `failure (${report.harnessErrors}, ${report.providerCutoffs} and ${report.unfinished} here). On a few dozen tasks the interval ` +
      "is wide: at 25 tasks it spans up to about 37 points (7 of 25 is 14% to 48%), so one run " +
      "cannot tell apart two agents a few points apart.",
    "",
    "## Claimed done against the hidden tests",
    "",
    "| | Tests passed | Tests failed |",
    "|---|---|---|",
    `| Claimed done | ${agreement.claimedPassed} | ${agreement.claimedFailed} |`,
    `| Did not claim | ${agreement.unclaimedPassed} | ${agreement.unclaimedFailed} |`,
    "",
    agreement.precision === null
      ? "**Done-precision: no claims of done to judge.**"
      : `**Done-precision ${percent(agreement.precision.rate)}** ` +
        `(${agreement.claimedPassed} of ${agreement.claimedPassed + agreement.claimedFailed} claims ` +
        `of done passed), 95% interval ${percent(agreement.precision.low)} to ` +
        `${percent(agreement.precision.high)} (Wilson).`,
    "",
    `Agreement ${percent(agreement.rate)} of the ${report.trials - agreement.notRun} trials the ` +
      `agent ran (${agreement.notRun} left out: a harness error, no result, no reward, never ` +
      "finished, or the published answer reached it). " +
      "Claimed done means the agent's run ended of its own accord and handed back; harbor/README.md, " +
      '"Comparing agents", says what that is for each agent. Its prose is not read.',
    "",
    "## Cost",
    "",
    (cost.perPricedTrialUsd === null
      ? "No trial could be priced"
      : `${dollars(cost.usd)} for ${cost.priced} priced trials, ${dollars(cost.perPricedTrialUsd)} a trial`) +
      (cost.unpriced > 0
        ? `; ${cost.unpriced} not priced (no result, or a paid model with no price)`
        : "") +
      `. Tokens as the agent counted them (Nap) or as Harbor's adapter recorded them (any other), ` +
      `priced by one table, ${cost.priceTableVersion}, a \`:free\` model at $0: an estimate, not a ` +
      "bill, and never the adapter's own dollar figure.",
    "",
    `${report.steps === null ? "Steps and model requests not counted by this agent" : `${report.steps} steps, ${report.requests ?? 0} model requests`}, ` +
      `${report.usage.inputTokens} input ` +
      `(${report.usage.cacheReadTokens ?? 0} from cache) and ${report.usage.outputTokens} output tokens.`,
    "",
    ...(report.review === null ? [] : renderReview(report.review)),
    "## Failures by kind",
    "",
    ...Object.entries(report.failures).map(
      ([kind, tasks]) =>
        `- **${FAILURE_KINDS[kind as FailureKind]}** (${tasks.length}): ${tasks.join(", ")}`,
    ),
    ...(Object.keys(report.failures).length === 0 ? ["None."] : []),
    "",
    "## Tasks",
    "",
    `| Task | Passed | Claimed done | Failure | Steps | Requests | Cost | Time |${reviewed ? " Reviews (sent back) |" : ""}`,
    `|---|---|---|---|---|---|---|---|${reviewed ? "---|" : ""}`,
    ...report.rows.map(
      (row) =>
        `| ${row.task} | ${row.passed ? "yes" : "no"} | ${row.claimedDone ? "yes" : "no"} | ` +
        `${row.kind ?? ""} | ${row.steps ?? "—"} | ${row.requests ?? "—"} | ${dollars(row.usd)} | ` +
        `${row.durationMs === null ? "—" : `${Math.round(row.durationMs / 1_000)}s`} |` +
        (reviewed
          ? ` ${row.reviews === null ? "—" : `${row.reviews} (${row.sentBack ?? 0})`} |`
          : ""),
    ),
    "",
  ];
  return lines.join("\n");
}

/**
 * Only the fields of Harbor's per-trial `result.json` the report reads; the rest is Harbor's and
 * may change without this caring.
 */
const HarborTrialSchema = z.looseObject({
  task_name: z.string().min(1),
  trial_name: z.string().min(1),
  verifier_result: z
    .looseObject({ rewards: z.looseObject({ reward: z.number() }).nullish() })
    .nullish(),
  exception_info: z.looseObject({ exception_type: z.string() }).nullish(),
  agent_info: z
    .looseObject({
      name: z.string(),
      model_info: z.looseObject({ name: z.string(), provider: z.string().nullish() }).nullish(),
    })
    .nullish(),
  agent_result: HarborAgentResultSchema.nullish(),
  agent_execution: z
    .looseObject({ started_at: z.string().nullish(), finished_at: z.string().nullish() })
    .nullish(),
});

/** How long Harbor timed the agent's run, or `null` when it did not record both ends. */
function harborDuration(
  timing: z.infer<typeof HarborTrialSchema>["agent_execution"],
): number | null {
  const start = Date.parse(timing?.started_at ?? "");
  const end = Date.parse(timing?.finished_at ?? "");
  return Number.isNaN(start) || Number.isNaN(end) ? null : end - start;
}

/** The part of a job's `config.json` that names the datasets it ran. */
const HarborJobConfigSchema = z.looseObject({
  datasets: z
    .array(z.looseObject({ name: z.string().nullish(), ref: z.string().nullish() }))
    .nullish(),
});

/**
 * The part of a job's `lock.json` that lists its trials: one entry per trial Harbor resolved, so
 * a glob in `-i` is already expanded and each of several attempts at a task is its own entry.
 */
export const HarborJobLockSchema = z.looseObject({
  trials: z.array(z.looseObject({ task: z.looseObject({ name: z.string().min(1) }) })),
});

/**
 * What `harbor-combine.ts` records in a combined job's `combined.json`: the two runs, and what it
 * did with each cut-off and each rerun trial.
 */
/** A run by its workflow job name, and its Actions run's link when the name gives one. */
const RunRefSchema = z.object({ job: z.string(), run: z.string().nullable() });
export const CombinedRunsSchema = z.object({
  original: RunRefSchema,
  rerun: RunRefSchema,
  /** A cut-off of the original's, replaced by the rerun's trial of that task. */
  replaced: z.array(z.object({ task: z.string(), original: z.string(), rerun: z.string() })),
  /** A cut-off left as it was: the rerun planned it but never finished it, or never ran it. */
  notReplaced: z.array(
    z.object({ task: z.string(), why: z.enum(["rerun_unfinished", "not_rerun"]) }),
  ),
  /** A task the rerun ran whose original trial was no cut-off, so its first result stands. */
  ignored: z.array(z.object({ task: z.string(), original: z.string() })),
});
export type CombinedRuns = z.infer<typeof CombinedRunsSchema>;

export type JobRecord = {
  /** Every planned task: a finished trial, or a record that it never finished. */
  trials: TrialRecord[];
  /** `name@ref` of each dataset the job ran, as Harbor resolved it, or `null`. */
  dataset: string | null;
  /** How the job was combined from a run and its rerun, or `null` for a run as it ran. */
  combined: CombinedRuns | null;
};

/**
 * A Harbor job directory read back: each subdirectory with a trial's `result.json`, plus a record
 * for each trial the job's `lock.json` planned beyond those, which is a trial that never ended.
 */
export function readJob(jobDir: string): JobRecord {
  const config = HarborJobConfigSchema.safeParse(readJson(join(jobDir, "config.json")));
  const datasets = config.success ? (config.data.datasets ?? []) : [];
  const trials: TrialRecord[] = [];
  for (const entry of readdirSync(jobDir).sort()) {
    const dir = join(jobDir, entry);
    if (!statSync(dir).isDirectory()) continue;
    const harbor = HarborTrialSchema.safeParse(readJson(join(dir, "result.json")));
    if (!harbor.success) continue;
    const { agent_info: agent, agent_result: usage } = harbor.data;
    // A job written before Harbor recorded the agent was Nap's: nothing else ran under it then.
    const run = readAgentRun(
      agent?.name ?? "nap",
      agent?.model_info?.name ?? "",
      dir,
      usage ?? null,
      harborDuration(harbor.data.agent_execution),
    );
    trials.push({
      task: harbor.data.task_name,
      trial: harbor.data.trial_name,
      reward: harbor.data.verifier_result?.rewards?.reward ?? null,
      exception: harbor.data.exception_info?.exception_type ?? null,
      model: agent?.model_info?.name ?? null,
      run,
      leaks: findAnswerLeaks(harbor.data.task_name, dir),
    });
  }
  // Counted per task rather than matched by name, so a task run several times is short exactly
  // as many records as it has attempts that never finished.
  const lock = HarborJobLockSchema.safeParse(readJson(join(jobDir, "lock.json")));
  const unmatched = new Map<string, number>();
  for (const planned of lock.success ? lock.data.trials : [])
    unmatched.set(planned.task.name, (unmatched.get(planned.task.name) ?? 0) + 1);
  for (const trial of trials) unmatched.set(trial.task, (unmatched.get(trial.task) ?? 0) - 1);
  for (const [task, missing] of unmatched)
    for (let n = 0; n < missing; n += 1)
      trials.push({
        task,
        trial: null,
        reward: null,
        exception: null,
        model: null,
        run: null,
        leaks: [],
      });
  const named = datasets.flatMap((dataset) =>
    dataset.name ? [dataset.ref ? `${dataset.name}@${dataset.ref}` : dataset.name] : [],
  );
  return {
    trials,
    dataset: named.length === 0 ? null : named.join(", "),
    combined: readCombined(jobDir),
  };
}

/**
 * The job's `combined.json`, or `null` when it has none. One that does not parse throws: a report
 * that dropped it would present a combined run as one that ran whole.
 */
function readCombined(jobDir: string): CombinedRuns | null {
  const path = join(jobDir, "combined.json");
  if (!existsSync(path)) return null;
  const parsed = CombinedRunsSchema.safeParse(readJson(path));
  if (!parsed.success) throw new Error(`${path} is not a combined run's record: ${parsed.error}`);
  return parsed.data;
}

/** A JSON file's value, or `undefined` when it is missing or does not parse. */
export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function renderReview(review: NonNullable<BenchmarkReport["review"]>): string[] {
  return [
    "## Review",
    "",
    // Tasks, reviews and send-backs are three different counts: one task can be reviewed, and
    // sent back, more than once, so a count of tasks must never be called a count of claims.
    `The reviewer checked the agent's claims of done on ${count(review.reviewed, "task")} ` +
      `(${count(review.reviews, "review")}) and sent the work back at least once on ` +
      `${review.sentBack} (${count(review.sendBacks, "send-back")} in all), each time with a ` +
      `problem it proved. Of those tasks, ${review.sentBackPassed} passed in the end, ` +
      `${review.sentBackClaimedFailed} ${review.sentBackClaimedFailed === 1 ? "was" : "were"} ` +
      "claimed done again and failed, and " +
      `${review.sentBackStepBudget} ran out of steps fixing it.`,
    "",
    `${count(review.reviews, "review")} took ${count(review.steps, "model call")} and ${dollars(review.usd)}. Both ` +
      "are inside the totals above, and none of those calls is counted in the agent's steps, " +
      "which stay capped across every round of a task.",
    "",
    ...renderWrote(review.wrote, review.unknownWrites),
    "",
    review.unreviewed.length > 0
      ? `**Claims that reached the tests unreviewed:** ${review.unreviewed
          .map((entry) => `${entry.task} (${entry.reason.replaceAll("_", " ")})`)
          .join(", ")}.`
      : review.unreviewedRecorded
        ? "Every last claim of done had a review that finished."
        : "Whether each last claim of done was reviewed was not recorded for every trial.",
    "",
  ];
}

/** `1 task`, `3 tasks`: a count with its noun. */
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Where a review's commands wrote in a task's directory, and whether that was put back. */
function renderWrote(
  wrote: NonNullable<BenchmarkReport["review"]>["wrote"],
  unknown: readonly string[],
): string[] {
  const unread =
    unknown.length === 0
      ? []
      : [
          "**What a review wrote could not be read, so nothing was put back and a review could " +
            `have changed the answer itself:** ${unknown.join(", ")}.`,
        ];
  if (wrote.length === 0)
    return unknown.length === 0
      ? ["No review's commands wrote a file in a task's directory."]
      : unread;
  const list = (entries: typeof wrote) =>
    entries.map((entry) => `${entry.task} (${entry.files.join(", ")})`).join("; ");
  const kept = wrote.filter((entry) => !entry.restored);
  const putBack = wrote.filter((entry) => entry.restored);
  return [
    ...(putBack.length === 0
      ? []
      : [`Put back after the review, as it was before: ${list(putBack)}.`]),
    ...(kept.length === 0
      ? []
      : [`**Not put back, so the review itself could have changed the answer:** ${list(kept)}.`]),
    ...unread,
  ];
}
