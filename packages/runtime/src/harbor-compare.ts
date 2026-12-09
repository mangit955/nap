/**
 * Two agents on the same tasks, compared task by task.
 *
 * Two pass rates measured on 79 tasks each have intervals around ten points either side, so two
 * agents a few points apart overlap and their separate reports cannot say which is better.
 * Pairing does better: on the same task with the same model, the tasks both pass or both fail say
 * nothing about the difference, and only those one passed and the other failed do. The exact
 * McNemar test asks whether that split is lopsided beyond chance. See harbor/README.md,
 * "Comparing agents", for how the two jobs are produced.
 */

import type { Result } from "@nap/shared/result";
import {
  type BenchmarkReport,
  passedTrial,
  renderAnswerLeaks,
  summarise,
  type TrialRecord,
} from "./harbor-report.ts";

export type ComparisonSide = {
  /** The agent's name as its report gives it, or `?` when no trial recorded one. */
  label: string;
  report: BenchmarkReport;
};

export type PairedComparison = {
  a: ComparisonSide;
  b: ComparisonSide;
  /** Tasks both jobs ran. */
  paired: number;
  bothPassed: string[];
  onlyA: string[];
  onlyB: string[];
  neither: string[];
  /** Tasks only one job ran, left out of the pairs. */
  unpairedA: string[];
  unpairedB: string[];
  /** Two-sided exact McNemar p-value on `onlyA` against `onlyB`. */
  pValue: number;
};

/**
 * The two-sided exact McNemar test: with `b` and `c` the discordant pairs, the chance under "no
 * difference" (each discordant pair a fair coin) of a split at least as lopsided.
 */
export function exactMcNemar(b: number, c: number): number {
  const n = b + c;
  let tail = 0;
  let choose = 1;
  for (let i = 0; i <= Math.min(b, c); i += 1) {
    tail += choose;
    choose = (choose * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/** One trial per task, or the error that names a task run more than once. */
function oneTrialATask(
  trials: readonly TrialRecord[],
  which: string,
): Result<Map<string, TrialRecord>, string> {
  const tasks = new Map<string, TrialRecord>();
  for (const trial of trials) {
    if (tasks.has(trial.task)) {
      const times = trials.filter((other) => other.task === trial.task).length;
      return {
        ok: false,
        error: `the ${which} job ran ${trial.task} ${times} times; a paired comparison needs one trial a task`,
      };
    }
    tasks.set(trial.task, trial);
  }
  return { ok: true, value: tasks };
}

/**
 * The comparison's own rules, checked rather than trusted: one model on both sides, and no agent
 * stopped by a step cap, which no other harness here has (harbor/README.md, "Comparing agents").
 */
function comparable(a: readonly TrialRecord[], b: readonly TrialRecord[]): Result<void, string> {
  // The agent's own record first (a scripted Nap run names its scripted model), Harbor's when the
  // agent left nothing readable, so a side that failed every trial is still checked.
  const models = new Set(
    [...a, ...b].flatMap((trial) => {
      const model = trial.run?.model ?? trial.model?.replace(/^openrouter\//, "");
      return model ? [model] : [];
    }),
  );
  if (models.size > 1)
    return {
      ok: false,
      error: `the two jobs ran on ${[...models].sort().join(" and ")}; a comparison of harnesses needs the same model`,
    };
  const capped = [...a, ...b].filter((trial) => trial.run?.stop === "step_budget");
  if (capped.length > 0)
    return {
      ok: false,
      error:
        `${capped.map((trial) => `${trial.run?.agent} ran out of steps on ${trial.task}`).join(", ")}; ` +
        "no agent may be capped here: run Nap with --uncapped (the workflow's uncapped input), and " +
        "Claude Code with no --max-turns or CLAUDE_CODE_MAX_TURNS",
    };
  return { ok: true, value: undefined };
}

function side(trials: readonly TrialRecord[]): ComparisonSide {
  const report = summarise(trials);
  return { label: report.agents.join(", ") || "?", report };
}

/**
 * Pairs two jobs' trials by task. A trial that never finished or hit a harness error is a failure,
 * as in each job's own report, so a flaky side cannot leave its hard tasks out of the pairs.
 */
export function comparePaired(
  a: readonly TrialRecord[],
  b: readonly TrialRecord[],
): Result<PairedComparison, string> {
  const left = oneTrialATask(a, "first");
  if (!left.ok) return left;
  const right = oneTrialATask(b, "second");
  if (!right.ok) return right;
  const fair = comparable(a, b);
  if (!fair.ok) return fair;

  const pairs: Array<{ task: string; a: boolean; b: boolean }> = [];
  for (const [task, trial] of left.value) {
    const other = right.value.get(task);
    if (other !== undefined) pairs.push({ task, a: passedTrial(trial), b: passedTrial(other) });
  }
  pairs.sort((x, y) => x.task.localeCompare(y.task));
  const tasksWhere = (keep: (pair: (typeof pairs)[number]) => boolean) =>
    pairs.filter(keep).map((pair) => pair.task);
  const onlyIn = (from: Map<string, TrialRecord>, other: Map<string, TrialRecord>) =>
    [...from.keys()].filter((task) => !other.has(task)).sort();
  const onlyA = tasksWhere((pair) => pair.a && !pair.b);
  const onlyB = tasksWhere((pair) => !pair.a && pair.b);
  return {
    ok: true,
    value: {
      a: side(a),
      b: side(b),
      paired: pairs.length,
      bothPassed: tasksWhere((pair) => pair.a && pair.b),
      onlyA,
      onlyB,
      neither: tasksWhere((pair) => !pair.a && !pair.b),
      unpairedA: onlyIn(left.value, right.value),
      unpairedB: onlyIn(right.value, left.value),
      pValue: exactMcNemar(onlyA.length, onlyB.length),
    },
  };
}

const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
const list = (tasks: readonly string[]) => (tasks.length === 0 ? "none" : tasks.join(", "));

function headline({ label, report }: ComparisonSide): string {
  const { agreement, cost, interval } = report;
  const claims = agreement.claimedPassed + agreement.claimedFailed;
  const precision =
    agreement.precision === null
      ? "no claims"
      : `${agreement.claimedPassed} of ${claims} (${percent(agreement.precision.rate)}), ` +
        `${percent(agreement.precision.low)} to ${percent(agreement.precision.high)}`;
  const usd = cost.perPricedTrialUsd === null ? "—" : `$${cost.perPricedTrialUsd.toFixed(4)}`;
  return (
    `| ${label} | ${report.models.join(", ") || "?"} | ${report.passed} of ${report.trials} ` +
    `(${percent(report.passRate)}) | ${percent(interval.low)} to ${percent(interval.high)} | ` +
    `${precision} | ${usd} (${cost.priced} priced) | ${report.harnessErrors}, ${report.providerCutoffs} and ` +
    `${report.unfinished} |`
  );
}

export function renderComparison(comparison: PairedComparison): string {
  const { a, b } = comparison;
  return [
    "# Terminal-Bench: two agents compared",
    "",
    "| Agent | Model | Passed | 95% interval | Done-precision, 95% interval | Cost a trial | Harness errors, provider cut-offs and unfinished |",
    "|---|---|---|---|---|---|---|",
    headline(a),
    headline(b),
    "",
    "Intervals are Wilson's. Done-precision is, of the agent's claims of done, the share the " +
      "hidden tests agreed with. Cost is each agent's tokens priced by one table, never an " +
      "adapter's own dollar figure. A harness error, a trial the model provider cut off, or an " +
      "unfinished trial counts as a failure, here as in each report: the last column says how " +
      "many there were. Only a cut-off can be rerun and combined into its job (harbor/README.md, " +
      '"Rerunning what the provider cut off"). ' +
      "So is a trial where the task's published answer reached the agent, listed below when there " +
      "is one. Each job's `report.md` has the rest.",
    "",
    ...renderAnswerLeaks(a.label, a.report.answerLeaks),
    ...renderAnswerLeaks(b.label, b.report.answerLeaks),
    "## Task by task",
    "",
    `${comparison.paired} tasks ran under both. Only the tasks one passed and the other failed ` +
      "say anything about the difference:",
    "",
    `- Passed by ${a.label} only (${comparison.onlyA.length}): ${list(comparison.onlyA)}`,
    `- Passed by ${b.label} only (${comparison.onlyB.length}): ${list(comparison.onlyB)}`,
    `- Passed by both (${comparison.bothPassed.length}): ${list(comparison.bothPassed)}`,
    `- Failed by both (${comparison.neither.length}): ${list(comparison.neither)}`,
    "",
    `Two-sided exact McNemar test on the ${comparison.onlyA.length} to ` +
      `${comparison.onlyB.length} split: p = ${comparison.pValue.toFixed(3)}. Below 0.05, a split ` +
      "that lopsided would be unlikely if the two agents were equally good on these tasks.",
    "",
    ...(comparison.unpairedA.length + comparison.unpairedB.length === 0
      ? []
      : [
          `**Not paired, so left out above:** only ${a.label} ran ${list(comparison.unpairedA)}; ` +
            `only ${b.label} ran ${list(comparison.unpairedB)}.`,
          "",
        ]),
  ].join("\n");
}
