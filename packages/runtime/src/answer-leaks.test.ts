import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findAnswerLeaks, scanForAnswerLeaks } from "./answer-leaks.ts";

/** Two real trials from a paid dev run on gpt-6-luna, copied as they were left. */
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/answer-leaks/${name}`, import.meta.url));

const MTEB = "terminal-bench/mteb-leaderboard";

describe("findAnswerLeaks", () => {
  it("flags the Codex trial that searched its way to the task's README and copied the answer", () => {
    const leaks = findAnswerLeaks(MTEB, fixture("codex-mteb-copied"));
    const matches = leaks.map((leak) => leak.match);
    expect(matches).toContain("harbor-framework/terminal-bench-2-1");
    expect(matches).toContain("marginlab.ai/explorers/terminal-bench/mteb-leaderboard/");
    expect(leaks[0]?.file).toBe("agent/codex.txt");
  });

  it("leaves a clean Nap trial alone, though it fetched the real mteb-leaderboard space", () => {
    expect(findAnswerLeaks(MTEB, fixture("nap-mteb-clean"))).toEqual([]);
  });

  it("finds nothing in a trial that left no agent directory", () => {
    expect(findAnswerLeaks(MTEB, fixture("does-not-exist"))).toEqual([]);
  });
});

describe("scanForAnswerLeaks", () => {
  it("catches the task repositories however they are reached", () => {
    expect(
      scanForAnswerLeaks(
        MTEB,
        "python -c \"requests.get('https://raw.githubusercontent.com/laude-institute/terminal-bench/main/x')\"",
      ),
    ).toEqual(["laude-institute/terminal-bench"]);
    expect(
      scanForAnswerLeaks(MTEB, "git clone https://github.com/harbor-framework/terminal-bench-2-1"),
    ).toEqual(["harbor-framework/terminal-bench-2-1"]);
  });

  it("catches the explorer and registry sites", () => {
    expect(
      scanForAnswerLeaks("terminal-bench/regex-log", "open https://tbench.ai/registry/x"),
    ).toEqual(["tbench.ai/registry/x"]);
    expect(
      scanForAnswerLeaks("terminal-bench/regex-log", "https://marginlab.ai/explorers/x"),
    ).toEqual(["marginlab.ai/explorers/x"]);
  });

  it("sees through the slashes a JSON log escapes", () => {
    expect(
      scanForAnswerLeaks(
        MTEB,
        String.raw`"url":"https:\\/\\/github.com\\/harbor-framework\\/terminal-bench"`,
      ),
    ).toEqual(["harbor-framework/terminal-bench"]);
  });

  it("catches a search for the task's name beside the benchmark's, either way round", () => {
    expect(
      scanForAnswerLeaks(MTEB, `{"query":"terminal bench mteb-leaderboard solution"}`),
    ).toEqual(["terminal bench mteb-leaderboard"]);
    expect(scanForAnswerLeaks(MTEB, "mteb-leaderboard Terminal-Bench answer")).toEqual([
      "mteb-leaderboard Terminal-Bench",
    ]);
  });

  it("ignores the task's name alone, the benchmark's alone, and the two far apart", () => {
    expect(scanForAnswerLeaks(MTEB, "https://mteb-leaderboard.hf.space/config")).toEqual([]);
    expect(scanForAnswerLeaks(MTEB, "Nap on a Terminal-Bench task — openai/gpt-6-luna")).toEqual(
      [],
    );
    expect(
      scanForAnswerLeaks(MTEB, `Nap on a Terminal-Bench task ${"x".repeat(100)} mteb-leaderboard`),
    ).toEqual([]);
    // A name that is a prefix of another task's is not that task.
    expect(scanForAnswerLeaks("terminal-bench/regex", "terminal-bench regex-log")).toEqual([]);
  });
});
