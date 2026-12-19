// Fails when a source file grows past FILE_SIZE_LIMIT lines. An agent reads a file that size in
// windows, or whole at the cost of the files it needs beside it; either way it edits against the
// part it saw and misses the part it did not.
//
//   bun run file-size            the working tree, untracked files included
//   bun run file-size --staged   the next commit, as git's index holds it (the pre-commit hook)
//
// No file may be over: one that grows past the limit is split, not excused.
// CI's `check` job and check:changed both run this. Tested in test/file-size.test.ts.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { LINE_BREAK, readSources } from "./source-files.ts";

/**
 * 800 lines of this repo's TypeScript is about 36 KB, or 9,000 tokens: one Read shows it whole,
 * with room for the files beside it. At 800, twelve files were over, one pull request each to
 * bring under; at 600 it was 27.
 */
export const FILE_SIZE_LIMIT = 800;

/** Lines as JavaScript counts them, a last line with no break after it included. */
export function lineCount(text: string): number {
  const lines = text.split(LINE_BREAK);
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

/** What is wrong, one line per file over the limit, given every measured file's line count. */
export function checkSizes(lines: Readonly<Record<string, number>>): string[] {
  return Object.entries(lines)
    .filter(([, count]) => count > FILE_SIZE_LIMIT)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([path, count]) =>
        `${path}: ${count} lines, over the ${FILE_SIZE_LIMIT}-line limit. Split it: move a part that stands on its own to a file of its own.`,
    );
}

// No flag, or `--staged` to read the next commit instead of the working tree.
const Args = z
  .union([z.tuple([]), z.tuple([z.literal("--staged")])])
  .transform((args) => ({ staged: args.length === 1 }));

function main(root: string, staged: boolean): number {
  const lines: Record<string, number> = {};
  for (const [path, text] of readSources(root, staged)) lines[path] = lineCount(text);
  const problems = checkSizes(lines);
  if (problems.length === 0) {
    console.log(`file-size: no source file is over ${FILE_SIZE_LIMIT} lines.`);
    return 0;
  }
  for (const line of problems) console.error(`file-size: ${line}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Args.safeParse(process.argv.slice(2));
  if (!args.success) {
    console.error("usage: bun run file-size [--staged]");
    process.exitCode = 2;
  } else process.exitCode = main(join(import.meta.dirname, ".."), args.data.staged);
}
