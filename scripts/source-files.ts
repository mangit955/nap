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
 * The repository's files at root, as the gates and the repo-wide tests in test/ see them: tracked
 * ones and untracked ones git does not ignore, so a new file is checked before it is ever added.
 * Asked of git rather than read off the disk, because a checkout holds folders git ignores: a
 * package deleted on main leaves its `node_modules` behind, and a walk of `packages/*` once found
 * a "package" with no `src` and threw. A file deleted from the working tree but not yet from the
 * index is gone, not empty. `git` throws on a failed call, which would otherwise list nothing and
 * pass. git also obeys its environment (`GIT_INDEX_FILE` names another index, and the tracked
 * files go), so the gates run with `bun --no-env-file`: a committed .env never reaches it.
 */
export function repoFiles(root: string): string[] {
  // A path git cannot merge is in the index once per side, so it would otherwise be read twice.
  const paths = new Set(
    git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
  );
  return [...paths].filter((path) => existsSync(join(root, path)));
}

// One line of `git ls-files -s`: mode, blob, stage, then a tab and the path.
const INDEX_ENTRY = /^(\d{6}) ([0-9a-f]+) (\d)\t(.*)$/s;

/**
 * Each regular file in git's index with its blob, the next commit's content. A symlink is held as
 * its target's path, which is not code, and a submodule as a commit: both are left out, as is an
 * unmerged path, which a commit cannot hold.
 */
function indexBlobs(root: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const line of git(root, ["ls-files", "-s", "-z"])) {
    const [, mode, blob, stage, path] = INDEX_ENTRY.exec(line) ?? [];
    if (path === undefined || blob === undefined)
      throw new Error(`unreadable index entry: ${line}`);
    if (stage === "0" && (mode === "100644" || mode === "100755")) blobs.set(path, blob);
  }
  return blobs;
}

/**
 * Files as git's index holds them, which is what the next commit will. Read by blob, not by
 * `:path`, which git parses (`:0:x.ts` is stage 0 of `x.ts`); one `git cat-file --batch` for all.
 * A path not in the index throws, as a failed read would otherwise pass for an empty file.
 */
export function readIndex(
  root: string,
  paths: readonly string[] | "measured",
): Map<string, string> {
  const blobs = indexBlobs(root);
  const wanted = paths === "measured" ? [...blobs.keys()].filter(isMeasured) : paths;
  const ids = wanted.map((path) => {
    const blob = blobs.get(path);
    if (blob === undefined) throw new Error(`${path}: not in git's index`);
    return blob;
  });
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: ids.map((id) => `${id}\n`).join(""),
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(`git cat-file exited ${result.status}: ${result.stderr}`);
  const out: Buffer = result.stdout;
  const texts = new Map<string, string>();
  let at = 0;
  for (const path of wanted) {
    const end = out.indexOf(10, at);
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(out.subarray(at, end).toString("utf8"))?.[1];
    if (size === undefined) throw new Error(`${path}: git cat-file could not read its blob`);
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
  if (staged) return readIndex(root, "measured");
  return new Map(
    repoFiles(root)
      .filter(isMeasured)
      .map((path) => [path, readFileSync(join(root, path), "utf8")]),
  );
}
