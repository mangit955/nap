// Fails when a source file grows past FILE_SIZE_LIMIT lines. An agent reads a file that size in
// windows, or whole at the cost of the files it needs beside it; either way it edits against the
// part it saw and misses the part it did not.
//
//   bun run file-size
//
// No file may be over: one that grows past the limit is split, not excused.
// CI's `check` job and check:changed both run this. Tested in test/file-size.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { measuredFiles } from "./source-files.ts";

/**
 * 800 lines of this repo's TypeScript is about 36 KB, or 9,000 tokens: one Read shows it whole,
 * with room for the files beside it. At 800, twelve files were over, one pull request each to
 * bring under; at 600 it was 27.
 */
export const FILE_SIZE_LIMIT = 800;

/** Lines as `wc -l` counts them, plus a last line with no newline after it. */
export function lineCount(text: string): number {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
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

function main(root: string): number {
  const lines: Record<string, number> = {};
  for (const path of measuredFiles(root))
    lines[path] = lineCount(readFileSync(join(root, path), "utf8"));
  const problems = checkSizes(lines);
  if (problems.length === 0) {
    console.log(`file-size: no source file is over ${FILE_SIZE_LIMIT} lines.`);
    return 0;
  }
  for (const line of problems) console.error(`file-size: ${line}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
