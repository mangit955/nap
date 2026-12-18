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
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { compareToAllowance, type Mismatch } from "./unused-code.ts";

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

/** Each measured file over the limit, with its line count. */
export function oversized(
  files: Readonly<Record<string, number>>,
  limit = FILE_SIZE_LIMIT,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(files).filter(([path, lines]) => isMeasured(path) && lines > limit),
  );
}

/** What to tell whoever made the mismatch, one line each. `lines` has every measured file. */
export function explain(
  mismatches: readonly Mismatch[],
  lines: Readonly<Record<string, number>>,
  limit = FILE_SIZE_LIMIT,
): string[] {
  return mismatches.map(({ kind: path, found, allowed }) => {
    if (allowed === 0)
      return `${path}: ${found} lines, over the ${limit}-line limit. Split it; never add it to file-size-allowance.json.`;
    if (found > allowed)
      return `${path}: ${found} lines, ${allowed} allowed. It may only shrink: move the new code to another file.`;
    const now = lines[path];
    if (now === undefined) return `${path}: gone. Remove it from file-size-allowance.json.`;
    if (now <= limit)
      return `${path}: ${now} lines, under the limit now. Remove it from file-size-allowance.json.`;
    return `${path}: ${found} lines, ${allowed} allowed. Lower it to ${found} in file-size-allowance.json.`;
  });
}

const AllowanceSchema = z.record(z.string(), z.int().positive());

/**
 * Tracked files and untracked ones git does not ignore, so a new file is measured before it is
 * ever added. `-z` keeps a path with a quote or a newline whole.
 */
function sourceFiles(root: string): string[] {
  const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // An empty list from a failed git call would otherwise pass as "every file is small".
  if (git.status !== 0) throw new Error(`git ls-files exited ${git.status}: ${git.stderr}`);
  return git.stdout.split("\0").filter(isMeasured);
}

function main(root: string): number {
  const lines: Record<string, number> = {};
  for (const path of sourceFiles(root)) {
    // A file deleted from the working tree but not yet from the index is gone, not empty.
    if (existsSync(join(root, path)))
      lines[path] = lineCount(readFileSync(join(root, path), "utf8"));
  }
  const allowance = AllowanceSchema.parse(
    JSON.parse(readFileSync(join(root, "file-size-allowance.json"), "utf8")),
  );
  const mismatches = compareToAllowance(oversized(lines), allowance);
  if (mismatches.length === 0) {
    console.log(
      `file-size: every file over ${FILE_SIZE_LIMIT} lines is in file-size-allowance.json, at its count.`,
    );
    return 0;
  }
  for (const line of explain(mismatches, lines)) console.error(`file-size: ${line}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
