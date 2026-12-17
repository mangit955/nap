/**
 * The orientation docs, held to a committed word count per file.
 *
 * `AGENTS.md` is read by every session, and an area's `AGENTS.md` by every session that edits
 * there; the gotchas are read through `bun run gotchas`, a bullet at a time, so a long bullet
 * costs whoever needs it. Either way nothing else notices words arrive. Same equality rule, for
 * the same reason, as `agent-context-budget.test.ts`: a shrink is recorded too, or its slack hides
 * the next addition. Words are counted as `wc -w` counts them. Every file in `docs/gotchas/` and
 * every tracked agent file (`agent-files.ts`) is counted, so a new one is budgeted when it is
 * added.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GOTCHAS_DIR } from "../scripts/gotchas.ts";
import { agentFiles, countWords } from "./agent-files.ts";
import budget from "./orientation-budget.json" with { type: "json" };

const repoRoot = join(import.meta.dirname, "..");

const FIXED = ["CONTEXT.md", "docs/architecture.md", "docs/commands.md", "docs/testing.md"];

function orientationFiles(): string[] {
  const gotchas = readdirSync(join(repoRoot, GOTCHAS_DIR))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `${GOTCHAS_DIR}/${name}`);
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "");
  return [...agentFiles(tracked).agents, ...FIXED, ...gotchas];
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
        "so the change is visible in review. Before adding words, see docs/gotchas/README.md.",
    ).toEqual(budget);
  });
});
