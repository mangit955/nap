/**
 * Whether a benchmark task's published answer reached the agent during a Harbor trial.
 *
 * Terminal-Bench's tasks, with their solutions and READMEs that state the expected answer, are
 * public: on GitHub under `harbor-framework` and `laude-institute`, on tbench.ai, and on explorer
 * sites such as marginlab's. Some tasks need the internet, so an agent cannot be cut off from
 * them; a Codex trial once passed `mteb-leaderboard` by web-searching its way to the task's README
 * and writing down the answer it stated. A pass like that measures nothing.
 *
 * This reads every file the agent left in the trial's `agent/` directory as plain text, so it
 * works for any agent without parsing its log: Codex's and Claude Code's logs and trajectories,
 * and Nap's, where a `python requests` fetch shows up as a command and its output. It flags any
 * mention of an answer source, whether the agent asked for it or a search handed it over: either
 * way the answer was in its context. It also flags any use of Codex's or Claude Code's built-in web
 * tools, which `harbor/nap_harbor/others.py` turns off: one that ran means the switch stopped
 * working, and its results cannot be vetted. harbor/README.md, "Published answers", says what a
 * flag does to the report.
 */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** One place an answer source showed up in what the agent left. */
export type AnswerLeak = {
  /** The file, relative to the trial's directory. */
  file: string;
  /** The text that matched, as found. */
  match: string;
};

/**
 * Where Terminal-Bench's answers are published. The repositories go by owner and name rather than
 * host, so a `git clone`, the raw and API hosts and a `gh` call are all caught.
 */
/** The rest of a URL, up to whatever a log or a JSON string ends it with. */
const URL_TAIL = String.raw`[^\s"'<>)\]\\]*`;

const ANSWER_SOURCES: readonly RegExp[] = [
  /\b(?:harbor-framework|laude-institute)\/terminal-bench[\w.-]*/gi,
  new RegExp(String.raw`\bmarginlab\.ai\/explorers${URL_TAIL}`, "gi"),
  new RegExp(String.raw`\btbench\.ai\b${URL_TAIL}`, "gi"),
  // A built-in web tool that ran: a Codex `web_search` item (in its events, its session rollout as
  // `web_search_call`, and Harbor's trajectory), or a Claude Code `WebSearch` or `WebFetch` call.
  /"(?:type|tool_name)":\s*"web_search(?:_call)?"/g,
  /"name":\s*"Web(?:Search|Fetch)"/g,
];

/**
 * How the benchmark is written, in a URL path, a search query or prose. Whole words only, so a
 * Verilog `testbench` next to a task's name is not the benchmark.
 */
const BENCHMARK = "(?<![\\w-])(?:terminal[-_ ]?bench|tbench)(?![a-z])";

/**
 * How close the task's name and the benchmark's must be to count as one search or one path. Tight,
 * because a task's name is often a real project's name too (mteb-leaderboard is a Hugging Face
 * space) and Nap's own log is headed "Nap on a Terminal-Bench task".
 */
const NEAR = 80;

/** At most this many leaks are kept for a trial: one is enough to taint it, a few to show why. */
const MAX_LEAKS = 5;

/**
 * The answer sources in `text`. `task` is Harbor's name for it (`terminal-bench/mteb-leaderboard`)
 * or the bare name; the bare name near the benchmark's counts as a search for its answer.
 */
export function scanForAnswerLeaks(task: string, text: string): string[] {
  // JSON logs escape a slash once or twice over, or as `\u002f`, and a URL may percent-encode it:
  // any of these would hide a URL from the patterns.
  const plain = text
    .replace(/\\+\//g, "/")
    .replace(/\\+u002f|%2f/gi, "/")
    .replace(/\\+u002d|%2d/gi, "-");
  // Written with hyphens, underscores or spaces, and bounded by anything but a word character or
  // a hyphen, so `regex` is not `regex-log`.
  const words = (task.split("/").at(-1) ?? task).split(/[-_ ]/).map(escapeRegExp);
  const name = `(?<![\\w-])${words.join("[-_ ]")}(?![\\w-])`;
  const nearTask = new RegExp(
    `(?:${BENCHMARK})[^\\n]{0,${NEAR}}?${name}|${name}[^\\n]{0,${NEAR}}?(?:${BENCHMARK})`,
    "gi",
  );
  const found = new Set<string>();
  for (const pattern of [...ANSWER_SOURCES, nearTask])
    for (const match of plain.matchAll(pattern)) found.add(match[0]);
  return [...found];
}

/** The answer sources in every file under the trial's `agent/` directory. */
export function findAnswerLeaks(task: string, trialDir: string): AnswerLeak[] {
  const leaks: AnswerLeak[] = [];
  for (const path of filesUnder(join(trialDir, "agent"))) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const match of scanForAnswerLeaks(task, text)) {
      leaks.push({ file: relative(trialDir, path), match });
      if (leaks.length >= MAX_LEAKS) return leaks;
    }
  }
  return leaks;
}

function filesUnder(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    // Not following links: one the agent pointed at a parent directory would never end.
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return filesUnder(path);
    return stat?.isFile() ? [path] : [];
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
