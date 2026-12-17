/**
 * The docs an agent reads before it changes anything, held to a committed word count.
 *
 * `AGENTS.md` tells every session to read these files, so each word in them is paid for by every
 * session that works in the repo, and nothing else notices a paragraph arrive. They grew that way:
 * the gotchas alone reached 37,000 words before they were trimmed to the rules that still stop a
 * mistake. Pinning each file's count in `orientation-budget.json` makes every change to it show up
 * in the diff that caused it, where a reviewer can ask whether the words earn their place. The
 * check is equality, not a ceiling, as in `agent-context-budget.test.ts`: a file that shrinks has
 * to be recorded too, or the slack it leaves hides the next addition.
 *
 * Words are counted as `wc -w` counts them: runs of non-whitespace. Every file in `docs/gotchas/`
 * is counted, so a new area file is budgeted from the commit that adds it.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// Imported rather than read from disk so the pre-commit hook's `vitest related` runs this test
// when only the budget is edited.
import budget from "./orientation-budget.json" with { type: "json" };

const repoRoot = join(import.meta.dirname, "..");

const FIXED = [
  "AGENTS.md",
  "CONTEXT.md",
  "docs/architecture.md",
  "docs/commands.md",
  "docs/testing.md",
];

function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

function orientationFiles(): string[] {
  const gotchas = readdirSync(join(repoRoot, "docs/gotchas"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/gotchas/${name}`);
  return [...FIXED, ...gotchas].sort();
}

function measure(): Record<string, number> {
  return Object.fromEntries(
    orientationFiles().map((path) => [
      path,
      countWords(readFileSync(join(repoRoot, path), "utf8")),
    ]),
  );
}

describe("countWords", () => {
  it("counts runs of non-whitespace, as wc -w does", () => {
    expect(countWords("  one two\n\tthree  `four-five`\n")).toBe(4);
    expect(countWords("")).toBe(0);
  });
});

describe("the orientation docs", () => {
  it("are the size the committed budget says", () => {
    expect(
      measure(),
      "An orientation doc changed size. Set test/orientation-budget.json to the measured counts, " +
        "so the change is visible in review. Every session reads these files: before adding words, " +
        "ask whether a test, a type or a lint could stop the mistake instead, and keep a gotcha " +
        "to its rule and the shortest reason (docs/gotchas/README.md).",
    ).toEqual(budget);
  });
});
