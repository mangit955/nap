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

/** Where shipped `AGENTS.md` files live; see the header. */
const PRODUCT = /^packages\/sandbox\/template\//;

/** The one line every `CLAUDE.md` holds. */
export const CLAUDE_IMPORT = "@AGENTS.md\n";

/** An area file is held under this many words, as `wc -w` counts them. */
export const AREA_WORD_LIMIT = 250;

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
 * to import, an area file over the word limit, or an area the root file's map does not name.
 */
export function findAgentFileProblems(files: ReadonlyMap<string, string>): AgentFileProblem[] {
  const { agents, claude } = agentFiles([...files.keys()]);
  const root = files.get("AGENTS.md") ?? "";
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
    if (!root.includes(`\`${folder}\``)) {
      problems.push({ path, problem: `the root AGENTS.md does not name \`${folder}\`` });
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
