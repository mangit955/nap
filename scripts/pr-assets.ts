// Publishes screenshots and recordings for a pull request without committing them to the PR.
//
// Proof images used to be committed under `docs/assets/<topic>/` so a PR body could link them,
// and every merge carried them into main: 69 MB and hundreds of files that only one PR ever
// looked at, which every search of the repo then waded through (they now live only at tag
// `pre-slim-2026-12`). This pushes the files to a `pr-assets/<topic>` branch that shares no history
// with main, and prints Markdown links pinned to that commit, so a PR body renders them and nothing
// reaches main.
//
//   bun run pr-assets <topic> <file>...
//
// The checkout is untouched: the commit is built in a throwaway index, never checked out.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** The branch a topic's files live on; agents named these by hand before this script existed. */
export function assetsBranch(topic: string): string {
  return `pr-assets/${topic}`;
}

/** A published batch: the commit on the topic's branch, and each file's path inside it. */
export type PublishedAssets = { sha: string; paths: string[] };

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();
}

/**
 * Commits `files` on top of the topic's branch on the remote (or as its first commit) and pushes
 * it. Throws when the topic is not a single plain folder name or git fails: this is a
 * command-line tool, and either is the caller's to fix.
 */
export function publishAssets({
  cwd,
  topic,
  files,
  remote = "origin",
}: {
  cwd: string;
  topic: string;
  files: string[];
  remote?: string;
}): PublishedAssets {
  if (!/^[\w][\w.-]*$/.test(topic)) {
    throw new Error(
      `topic must be one folder name of letters, digits, '.', '-' or '_': "${topic}"`,
    );
  }
  if (files.length === 0) throw new Error("no files to publish");

  const branch = assetsBranch(topic);
  let parent: string | null = null;
  try {
    const line = git(cwd, ["ls-remote", remote, `refs/heads/${branch}`]);
    if (line !== "") {
      git(cwd, ["fetch", "-q", remote, branch]);
      parent = git(cwd, ["rev-parse", "FETCH_HEAD"]);
    }
  } catch (error) {
    throw new Error(`could not read ${remote}/${branch}: ${String(error)}`);
  }

  const indexDir = mkdtempSync(join(tmpdir(), "nap-pr-assets-index-"));
  const env = { GIT_INDEX_FILE: join(indexDir, "index") };
  try {
    if (parent !== null) git(cwd, ["read-tree", parent], env);
    const paths = files.map((file) => {
      const path = basename(file);
      const blob = git(cwd, ["hash-object", "-w", file]);
      git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], env);
      return path;
    });
    const tree = git(cwd, ["write-tree"], env);
    const parentArgs = parent === null ? [] : ["-p", parent];
    const sha = git(cwd, ["commit-tree", tree, ...parentArgs, "-m", `assets: ${topic}`]);
    git(cwd, ["push", "-q", remote, `${sha}:refs/heads/${branch}`]);
    return { sha, paths };
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

/** `owner/repo` from a GitHub remote URL, or null for any other remote. */
export function repoSlug(remoteUrl: string): string | null {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remoteUrl);
  return match?.[1] ?? null;
}

/** One Markdown image per path, pinned to `sha` so a later push never changes what a PR shows. */
export function assetLinks(slug: string, sha: string, paths: string[]): string[] {
  return paths.map((path) => {
    const name = basename(path).replace(/\.[^.]+$/, "");
    const url = `https://github.com/${slug}/blob/${sha}/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`;
    return `![${name}](${url})`;
  });
}

function main(): void {
  const [topic, ...files] = process.argv.slice(2);
  if (topic === undefined || files.length === 0) {
    console.error("usage: bun run pr-assets <topic> <file>...");
    process.exit(2);
  }
  const cwd = process.cwd();
  const slug = repoSlug(git(cwd, ["remote", "get-url", "origin"]));
  if (slug === null) {
    console.error("origin is not a GitHub remote, so there is nowhere to link the files");
    process.exit(1);
  }
  const { sha, paths } = publishAssets({ cwd, topic, files });
  console.log(assetLinks(slug, sha, paths).join("\n"));
}

if (import.meta.main) main();
