import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assetLinks, publishAssets, repoSlug } from "../scripts/pr-assets.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A clone of a fresh bare remote, with one commit on main and a dirty working tree. */
function checkout(): { clone: string; remote: string; files: string } {
  const root = mkdtempSync(join(tmpdir(), "nap-pr-assets-"));
  scratch.push(root);
  const remote = join(root, "remote.git");
  const clone = join(root, "clone");
  const files = join(root, "shots");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, clone);
  for (const [key, value] of [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["commit.gpgsign", "false"],
  ] as const) {
    git(clone, "config", key, value);
  }
  writeFileSync(join(clone, "README.md"), "hello\n");
  git(clone, "add", "README.md");
  git(clone, "commit", "-q", "-m", "init");
  git(clone, "push", "-q", "origin", "main");
  writeFileSync(join(clone, "README.md"), "uncommitted edit\n");
  mkdirSync(files);
  writeFileSync(join(files, "before.png"), "before-bytes");
  writeFileSync(join(files, "after.png"), "after-bytes");
  return { clone, remote, files };
}

describe("publishAssets", () => {
  it("pushes files to the topic's assets branch without touching the checkout", () => {
    const { clone, remote, files } = checkout();
    const head = git(clone, "rev-parse", "HEAD");

    const result = publishAssets({
      cwd: clone,
      topic: "send-glide",
      files: [join(files, "before.png"), join(files, "after.png")],
    });

    expect(result.paths).toEqual(["before.png", "after.png"]);
    expect(git(remote, "rev-parse", "pr-assets/send-glide")).toBe(result.sha);
    expect(git(remote, "show", `${result.sha}:after.png`)).toBe("after-bytes");
    // The branch carries assets only: none of main's files, and no history from main.
    expect(git(remote, "ls-tree", "-r", "--name-only", result.sha).split("\n").sort()).toEqual([
      "after.png",
      "before.png",
    ]);
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
    expect(git(clone, "status", "--porcelain")).toBe("M README.md");
  });

  it("adds to a topic's branch, and gives another topic a branch of its own", () => {
    const { clone, remote, files } = checkout();
    const first = publishAssets({ cwd: clone, topic: "one", files: [join(files, "before.png")] });
    const second = publishAssets({ cwd: clone, topic: "one", files: [join(files, "after.png")] });
    const other = publishAssets({ cwd: clone, topic: "two", files: [join(files, "after.png")] });

    expect(git(remote, "rev-parse", `${second.sha}^`)).toBe(first.sha);
    expect(git(remote, "ls-tree", "-r", "--name-only", second.sha).split("\n")).toEqual([
      "after.png",
      "before.png",
    ]);
    expect(git(remote, "rev-parse", "pr-assets/two")).toBe(other.sha);
    expect(git(remote, "ls-tree", "-r", "--name-only", other.sha)).toBe("after.png");
  });

  it("refuses a topic that is not one plain folder name", () => {
    const { clone, files } = checkout();
    for (const topic of ["", "../escape", "a/b", ".hidden"]) {
      expect(() =>
        publishAssets({ cwd: clone, topic, files: [join(files, "before.png")] }),
      ).toThrow(/topic/);
    }
  });
});

describe("repoSlug", () => {
  it.each([
    ["git@github.com:mangit955/nap.git", "mangit955/nap"],
    ["https://github.com/mangit955/nap.git", "mangit955/nap"],
    ["https://github.com/mangit955/nap", "mangit955/nap"],
  ])("reads %s", (url, slug) => {
    expect(repoSlug(url)).toBe(slug);
  });

  it("returns null for a remote that is not on GitHub", () => {
    expect(repoSlug("/tmp/remote.git")).toBeNull();
  });
});

describe("assetLinks", () => {
  it("pins each link to the commit, so later pushes never change what a PR shows", () => {
    expect(assetLinks("o/r", "abc123", ["a b.png"])).toEqual([
      "![a b](https://github.com/o/r/blob/abc123/a%20b.png?raw=true)",
    ]);
  });
});
