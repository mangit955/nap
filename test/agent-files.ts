/**
 * The files a coding agent loads by itself: the root `AGENTS.md` and one per area.
 *
 * Codex reads every `AGENTS.md` from the repository root down to its working folder. Claude Code
 * reads `CLAUDE.md` instead, the root one at start and an area's when it reads a file in that
 * folder, so each `CLAUDE.md` here is the one line `@AGENTS.md`, which imports its neighbour:
 * one text, both agents. An area file holds only the rules that matter on every edit there,
 * because it is paid for on every session that touches the area.
 *
 * `packages/sandbox/template/AGENTS.md` is not one of them: it ships inside every user's project
 * as its design brief, and is product, not orientation.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Where shipped `AGENTS.md` files live; see the header. */
const PRODUCT = /^packages\/sandbox\/template\//;

/** The one line every `CLAUDE.md` holds. */
export const CLAUDE_IMPORT = "@AGENTS.md\n";

/** An area file is held under this many words, as `wc -w` counts them. */
export const AREA_WORD_LIMIT = 250;

/** The row of the root map that names every area file; an area must be on it. */
const MAP_ROW = /^\| `<area>\/AGENTS\.md` \|.*$/m;

/** Tracked files still on disk, so an unstaged delete is reported rather than thrown on. */
export function trackedPaths(repoRoot: string): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(repoRoot, path)));
}

/** This repository's own `AGENTS.md` and `CLAUDE.md` files, from a list of tracked paths. */
export function agentFiles(tracked: readonly string[]): {
  agents: string[];
  claude: string[];
} {
  const own = tracked.filter((path) => !PRODUCT.test(path));
  return {
    agents: own.filter((path) => path === "AGENTS.md" || path.endsWith("/AGENTS.md")),
    claude: own.filter((path) => path === "CLAUDE.md" || path.endsWith("/CLAUDE.md")),
  };
}

/** The folder a file is in, `""` at the root. */
function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Runs of non-whitespace, as `wc -w` counts words. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

export type AgentFileProblem = { path: string; problem: string };

/**
 * What is wrong with a set of agent files: an `AGENTS.md` with no `CLAUDE.md` beside it (Claude
 * Code would never load it), a `CLAUDE.md` that is not the one import line or has no `AGENTS.md`
 * to import, an area file over the word limit, or an area the root map's `<area>/AGENTS.md` row
 * does not name (a mention elsewhere, such as the gotchas table, does not count).
 */
export function findAgentFileProblems(files: ReadonlyMap<string, string>): AgentFileProblem[] {
  const { agents, claude } = agentFiles([...files.keys()]);
  const mapRow = MAP_ROW.exec(files.get("AGENTS.md") ?? "")?.[0] ?? "";
  const problems: AgentFileProblem[] = [];
  for (const path of agents) {
    const folder = folderOf(path);
    const pair = folder === "" ? "CLAUDE.md" : `${folder}/CLAUDE.md`;
    if (!files.has(pair)) problems.push({ path, problem: `no ${pair} beside it` });
    if (folder === "") continue;
    const words = countWords(files.get(path) ?? "");
    if (words > AREA_WORD_LIMIT) {
      problems.push({ path, problem: `${words} words, over ${AREA_WORD_LIMIT}` });
    }
    if (!mapRow.includes(`\`${folder}\``)) {
      problems.push({ path, problem: `the root AGENTS.md's map row does not name \`${folder}\`` });
    }
  }
  for (const path of claude) {
    const folder = folderOf(path);
    const pair = folder === "" ? "AGENTS.md" : `${folder}/AGENTS.md`;
    if (files.get(path) !== CLAUDE_IMPORT) {
      problems.push({ path, problem: "is not exactly the line @AGENTS.md" });
    }
    if (!files.has(pair)) problems.push({ path, problem: `no ${pair} to import` });
  }
  return problems;
}
