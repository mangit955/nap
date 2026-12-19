// Which files count as source for the gates that measure it: scripts/file-size.ts and
// scripts/complexity.ts. One definition, so the two cannot drift apart on what they hold to a rule.
// Tested in test/file-size.test.ts, whose temporary repositories run them.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./check-changed.ts";

// What agents write and read as code. Python is harbor/'s alone and is not measured here, nor are
// stylesheets, which are read by selector rather than top to bottom.
// Any case: Bun runs `x.TS` as TypeScript, so it is source like `x.ts`.
const SOURCE = /\.[cm]?[jt]sx?$/i;
// Test files are left out: 26 of them are over 800 lines and 31 of their functions over the
// complexity limit, and a test file is read one `describe` at a time, by the name of the test that
// failed. Bringing them in is separate work.
const TEST = /\.test(?:-d)?\.[cm]?[jt]sx?$/i;
// The recorded replays Next serves from apps/web/public as they are: minified bundles built
// elsewhere, 118 functions over the complexity limit each, which nobody edits. biome.json leaves
// out the whole folder; only the bundles themselves are left out here, so a file written beside
// them is still measured.
const BUILT = /^apps\/web\/public\/replays\/.+\/assets\/[^/]+\.js$/;

/**
 * Every line break JavaScript counts. A file whose lines end in lone carriage returns runs in Bun
 * as the many lines it is, so splitting on `\n` alone would let it pass for one line.
 */
export const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/;

/** Whether a repo-relative path is a source file the gates measure. */
export function isMeasured(path: string): boolean {
  return SOURCE.test(path) && !TEST.test(path) && !BUILT.test(path);
}

/**
 * Every measured file in the repository at root: tracked ones and untracked ones git does not
 * ignore, so a new file is measured before it is ever added. A file deleted from the working tree
 * but not yet from the index is gone, not empty. `git` throws on a failed call, which would
 * otherwise list nothing and pass. git also obeys its environment (`GIT_INDEX_FILE` names another
 * index, and the tracked files go), so the gates run with `bun --no-env-file`: a committed .env
 * never reaches it.
 */
function measuredFiles(root: string): string[] {
  return git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).filter(
    (path) => isMeasured(path) && existsSync(join(root, path)),
  );
}

/**
 * Files as git's index holds them, which is what the next commit will: `git cat-file --batch`, one
 * process for every file, with paths and output separated by NUL. A path missing from the index
 * throws, as a failed read would otherwise pass for an empty file.
 */
export function readIndex(root: string, paths: readonly string[]): Map<string, string> {
  const result = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd: root,
    input: paths.map((path) => `:${path}\0`).join(""),
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(`git cat-file exited ${result.status}: ${result.stderr}`);
  const out: Buffer = result.stdout;
  const texts = new Map<string, string>();
  let at = 0;
  for (const path of paths) {
    const end = out.indexOf(0, at);
    const header = out.subarray(at, end).toString("utf8");
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1];
    if (size === undefined) throw new Error(`${path}: not in git's index (${header})`);
    texts.set(path, out.subarray(end + 1, end + 1 + Number(size)).toString("utf8"));
    at = end + 1 + Number(size) + 1;
  }
  return texts;
}

/**
 * Every measured file and its text: from the working tree, or with `staged` from git's index, the
 * next commit as the pre-commit hook checks it. The index holds no untracked file.
 */
export function readSources(root: string, staged: boolean): Map<string, string> {
  if (!staged)
    return new Map(
      measuredFiles(root).map((path) => [path, readFileSync(join(root, path), "utf8")]),
    );
  // An unmerged path is listed once per stage; a commit cannot hold one, so reading it throws.
  const paths = new Set(git(root, ["ls-files", "-z", "--cached"]).filter(isMeasured));
  return readIndex(root, [...paths]);
}
