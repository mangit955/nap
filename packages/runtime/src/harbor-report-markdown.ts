/**
 * A benchmark report written out as `report.md`: what `summarise` in `harbor-report.ts` found, in
 * the words and tables a reader sees. Every count comes from the report; what is worked out here is
 * only arithmetic over those counts for the prose, such as the pass rate over the trials the
 * provider never cut off.
 */

import type { z } from "zod";
import {
  type BenchmarkReport,
  type CombinedRuns,
  FAILURE_KINDS,
  type FailureKind,
  type RunRefSchema,
} from "./harbor-report.ts";
import { SCRIPTED_MODEL } from "./harbor-task-args.ts";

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
