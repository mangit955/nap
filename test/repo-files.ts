import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoFiles } from "../scripts/source-files.ts";

/** `packages/<name>` and `apps/<name>` folders that hold a `package.json` git would commit. */
export function workspaceDirs(files: readonly string[]): string[] {
  return files
    .filter((path) => /^(packages|apps)\/[^/]+\/package\.json$/.test(path))
    .map((path) => path.slice(0, -"/package.json".length))
    .sort();
}

/** The repository's files a test keeps, with their contents, by repo-relative path. */
export function repoSources(
  root: string,
  keep: (path: string) => boolean,
): { path: string; contents: string }[] {
  return repoFiles(root)
    .filter(keep)
    .map((path) => ({ path, contents: readFileSync(join(root, path), "utf8") }));
}
