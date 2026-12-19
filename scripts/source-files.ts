// Which files count as source for the gates that measure it: scripts/file-size.ts and
// scripts/complexity.ts. One definition, so the two cannot drift apart on what they hold to a rule.
// Tested in test/file-size.test.ts, whose temporary repositories run them.
import { existsSync } from "node:fs";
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
export function measuredFiles(root: string): string[] {
  return git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).filter(
    (path) => isMeasured(path) && existsSync(join(root, path)),
  );
}
