import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AREA_WORD_LIMIT,
  agentFiles,
  CLAUDE_IMPORT,
  findAgentFileProblems,
  trackedPaths,
} from "./agent-files.ts";

const repoRoot = join(import.meta.dirname, "..");

function realFiles(): Map<string, string> {
  const { agents, claude } = agentFiles(trackedPaths(repoRoot));
  return new Map(
    [...agents, ...claude].map((path) => [path, readFileSync(join(repoRoot, path), "utf8")]),
  );
}

describe("the agent files", () => {
  it("pair up, stay short and are on the root map", () => {
    expect(findAgentFileProblems(realFiles())).toEqual([]);
  });

  it("are found: the root and at least five areas", () => {
    // Guards against the check passing because the listing came back empty.
    const { agents } = agentFiles([...realFiles().keys()]);
    expect(agents).toContain("AGENTS.md");
    expect(agents.length).toBeGreaterThanOrEqual(6);
  });
});

describe("findAgentFileProblems", () => {
  const root = "| `<area>/AGENTS.md` | rules for `apps/api` | before editing |";
  const area = "- one rule.";

  it("passes a root and an area that pair up and are named", () => {
    const files = new Map([
      ["AGENTS.md", root],
      ["CLAUDE.md", CLAUDE_IMPORT],
      ["apps/api/AGENTS.md", area],
      ["apps/api/CLAUDE.md", CLAUDE_IMPORT],
    ]);
    expect(findAgentFileProblems(files)).toEqual([]);
  });

  it("reports an AGENTS.md Claude Code would never load, and a CLAUDE.md with nothing to import", () => {
    const files = new Map([
      ["AGENTS.md", root],
      ["CLAUDE.md", CLAUDE_IMPORT],
      ["apps/api/AGENTS.md", area],
      ["packages/db/CLAUDE.md", CLAUDE_IMPORT],
    ]);
    expect(findAgentFileProblems(files).map(({ path }) => path)).toEqual([
      "apps/api/AGENTS.md",
      "packages/db/CLAUDE.md",
    ]);
  });

  it("reports a CLAUDE.md holding anything but the import", () => {
    const files = new Map([
      ["AGENTS.md", root],
      ["CLAUDE.md", "@AGENTS.md\nand a rule of its own\n"],
    ]);
    expect(findAgentFileProblems(files)).toEqual([
      { path: "CLAUDE.md", problem: "is not exactly the line @AGENTS.md" },
    ]);
  });

  it("reports an area file over the limit, and one the root map does not name", () => {
    const files = new Map([
      ["AGENTS.md", root],
      ["CLAUDE.md", CLAUDE_IMPORT],
      ["apps/api/AGENTS.md", "word ".repeat(AREA_WORD_LIMIT + 1)],
      ["apps/api/CLAUDE.md", CLAUDE_IMPORT],
      ["packages/db/AGENTS.md", area],
      ["packages/db/CLAUDE.md", CLAUDE_IMPORT],
    ]);
    expect(findAgentFileProblems(files).map(({ problem }) => problem)).toEqual([
      `${AREA_WORD_LIMIT + 1} words, over ${AREA_WORD_LIMIT}`,
      "the root AGENTS.md's map row does not name `packages/db`",
    ]);
  });

  it("counts only the map row, not a mention elsewhere in the root file", () => {
    const files = new Map([
      ["AGENTS.md", `${root}\n| \`packages/db\` | gotchas |`],
      ["CLAUDE.md", CLAUDE_IMPORT],
      ["packages/db/AGENTS.md", area],
      ["packages/db/CLAUDE.md", CLAUDE_IMPORT],
    ]);
    expect(findAgentFileProblems(files)).toEqual([
      {
        path: "packages/db/AGENTS.md",
        problem: "the root AGENTS.md's map row does not name `packages/db`",
      },
    ]);
  });

  it("leaves the template's shipped design brief alone", () => {
    const files = new Map([
      ["AGENTS.md", root],
      ["CLAUDE.md", CLAUDE_IMPORT],
      ["packages/sandbox/template/AGENTS.md", "word ".repeat(1000)],
    ]);
    expect(findAgentFileProblems(files)).toEqual([]);
  });
});
