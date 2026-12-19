import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "../scripts/check-changed.ts";

/**
 * The repository's files as the repo-wide tests should see them: tracked ones and untracked ones
 * git does not ignore, so a new file is checked before it is ever added, as repo-relative paths.
 *
 * Asked of git rather than read off the disk, because a checkout holds folders git ignores: a
 * package deleted on main leaves its `node_modules` and `.turbo` behind, and a walk of `packages/*`
 * then found a "package" with no `src` or `package.json` and threw. A file deleted from disk but
 * still in the index is gone, not empty. `git` throws on a failed call, which would otherwise list
 * nothing and pass.
 */
export function repoFiles(root: string): string[] {
  // A path git cannot merge is in the index once per side, so it would otherwise be read twice.
  const paths = new Set(
    git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
  );
  return [...paths].filter((path) => existsSync(join(root, path)));
}

/** `packages/<name>` and `apps/<name>` folders that hold a `package.json` git would commit. */
export function workspaceDirs(files: readonly string[]): string[] {
  return files
    .filter((path) => /^(packages|apps)\/[^/]+\/package\.json$/.test(path))
    .map((path) => path.slice(0, -"/package.json".length))
    .sort();
}
