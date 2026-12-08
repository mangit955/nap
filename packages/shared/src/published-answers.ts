/**
 * Where Terminal-Bench's tasks are published, with their tests and solutions.
 *
 * They are public: on GitHub under `harbor-framework` and `laude-institute` (and in forks under
 * other owners), on tbench.ai, through Harbor's own registry, and on explorer sites such as
 * marginlab's. Some tasks need the internet, so an agent on a task's machine cannot be cut off
 * from the network, only from these. Two readers share this list, so they cannot drift apart: the
 * command guard on a task machine refuses a command that names one (`@nap/agent/safety/commands`),
 * and the report's answer-leak scan flags a trial whose logs name one afterwards
 * (`packages/runtime/src/answer-leaks.ts`), which also catches what found its way past the guard.
 */

/** The rest of a URL, up to whatever a log or a JSON string ends it with. */
const URL_TAIL = String.raw`[^\s"'<>)\]\\]*`;

/**
 * The publishers' addresses. The repositories go by owner and name rather than host, so a
 * `git clone`, the raw and API hosts and a `gh` call all match.
 */
export const PUBLISHED_ANSWER_SOURCES: readonly string[] = [
  String.raw`\b(?:harbor-framework|laude-institute)\/terminal-bench[\w.-]*`,
  String.raw`\bmarginlab\.ai\/explorers${URL_TAIL}`,
  String.raw`\btbench\.ai\b${URL_TAIL}`,
];

/**
 * How the benchmark is written, in a URL path, a search query, a dataset name or prose. Whole
 * words only, so a Verilog `testbench` is not the benchmark.
 */
export const BENCHMARK_NAME = String.raw`(?<![\w-])(?:terminal[-_ ]?bench|tbench)(?![a-z])`;

/**
 * `text` with the escapes that hide a URL undone: JSON escapes a slash once or twice over, or as
 * `/`, and a URL may percent-encode it.
 */
export function unescapeSlashes(text: string): string {
  return text
    .replace(/\\+\//g, "/")
    .replace(/\\+u002f|%2f/gi, "/")
    .replace(/\\+u002d|%2d/gi, "-");
}

/** Compiled once; not global, so a match leaves no `lastIndex` behind for the next call. */
const SOURCE_PATTERNS = PUBLISHED_ANSWER_SOURCES.map((source) => new RegExp(source, "i"));
const NAME_PATTERN = new RegExp(BENCHMARK_NAME, "i");

/** The first of the publishers' addresses in `text`, or `undefined`. */
export function publishedAnswerSource(text: string): string | undefined {
  return firstMatch(SOURCE_PATTERNS, text);
}

/** The benchmark's name as `text` writes it, or `undefined`. */
export function benchmarkName(text: string): string | undefined {
  return firstMatch([NAME_PATTERN], text);
}

function firstMatch(patterns: readonly RegExp[], text: string): string | undefined {
  const plain = unescapeSlashes(text);
  for (const pattern of patterns) {
    const match = pattern.exec(plain);
    if (match !== null) return match[0];
  }
  return undefined;
}
