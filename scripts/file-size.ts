// Fails when a source file grows past FILE_SIZE_LIMIT lines. An agent reads a file that size in
// windows, or whole at the cost of the files it needs beside it; either way it edits against the
// part it saw and misses the part it did not. The files already over the limit are listed in
// file-size-allowance.json with their line counts, and that list may only shrink.
//
//   bun run file-size
//
// A file over the limit that is not listed fails: split it. A listed file that grew fails too. A
// listed file that shrank, fell under the limit or was deleted fails until the allowance is
// lowered to match in the same change, so each split locks in. When every file is under the
// limit the allowance is `{}` and the limit is simply a rule.
// CI's `check` job and check:changed both run this. Tested in test/file-size.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { git } from "./check-changed.ts";

/**
 * 800 lines of this repo's TypeScript is about 36 KB, or 9,000 tokens: one Read shows it whole,
 * with room for the files beside it. At 800, twelve files were over, one pull request each to
 * bring under; at 600 it was 27.
 */
export const FILE_SIZE_LIMIT = 800;

// What agents write and read as code. Python is harbor/'s alone and is not measured here, nor are
// stylesheets, which are read by selector rather than top to bottom.
const SOURCE = /\.[cm]?[jt]sx?$/;
// Test files are left out for now: 26 of them are over the limit, and a test file is read one
// `describe` at a time, by the name of the test that failed. They come in once source is done.
const TEST = /\.test(?:-d)?\.[cm]?[jt]sx?$/;

/** Whether a repo-relative path is a file this gate measures. */
export function isMeasured(path: string): boolean {
  return SOURCE.test(path) && !TEST.test(path);
}

/** Lines as `wc -l` counts them, plus a last line with no newline after it. */
export function lineCount(text: string): number {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

/**
 * What is wrong, one line per file, given every measured file's line count and the allowance;
 * empty when every file over the limit is listed at its count.
 */
export function checkSizes(
  lines: Readonly<Record<string, number>>,
  allowance: Readonly<Record<string, number>>,
): string[] {
  const over = Object.keys(lines).filter((path) => (lines[path] ?? 0) > FILE_SIZE_LIMIT);
  const paths = [...new Set([...over, ...Object.keys(allowance)])].sort();
  return paths.flatMap((path) => {
    const found = lines[path];
    const allowed = allowance[path];
    if (found === allowed) return [];
    if (found === undefined) return [`${path}: gone. Remove it from file-size-allowance.json.`];
    if (allowed === undefined)
      return [
        `${path}: ${found} lines, over the ${FILE_SIZE_LIMIT}-line limit. Split it; never add it to file-size-allowance.json.`,
      ];
    if (found > allowed)
      return [
        `${path}: ${found} lines, ${allowed} allowed. It may only shrink: move the new code to another file.`,
      ];
    if (found <= FILE_SIZE_LIMIT)
      return [
        `${path}: ${found} lines, under the limit now. Remove it from file-size-allowance.json.`,
      ];
    return [
      `${path}: ${found} lines, ${allowed} allowed. Lower it to ${found} in file-size-allowance.json.`,
    ];
  });
}

const AllowanceSchema = z.record(z.string(), z.int().positive());

function main(root: string): number {
  const lines: Record<string, number> = {};
  // Tracked files and untracked ones git does not ignore, so a new file is measured before it is
  // ever added. `git` throws on a failed call, which would otherwise list nothing and pass.
  const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  for (const path of listed.filter(isMeasured)) {
    // A file deleted from the working tree but not yet from the index is gone, not empty.
    if (existsSync(join(root, path)))
      lines[path] = lineCount(readFileSync(join(root, path), "utf8"));
  }
  const allowance = AllowanceSchema.parse(
    JSON.parse(readFileSync(join(root, "file-size-allowance.json"), "utf8")),
  );
  const problems = checkSizes(lines, allowance);
  if (problems.length === 0) {
    console.log(
      `file-size: every file over ${FILE_SIZE_LIMIT} lines is in file-size-allowance.json, at its count.`,
    );
    return 0;
  }
  for (const line of problems) console.error(`file-size: ${line}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
