import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkSizes, FILE_SIZE_LIMIT, lineCount } from "../scripts/file-size.ts";
import { isMeasured } from "../scripts/source-files.ts";

describe("lineCount", () => {
  it("counts lines as wc -l does, and a last line with no newline too", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\nb\n")).toBe(2);
    expect(lineCount("a\nb")).toBe(2);
    expect(lineCount("\n\n")).toBe(2);
  });

  // JavaScript ends a line at any of these, so a file of lone carriage returns is as long as it looks
  // to Bun, though it has no newline.
  it("counts every line break JavaScript counts", () => {
    expect(lineCount("a\rb\r")).toBe(2);
    expect(lineCount("a\r\nb")).toBe(2);
    expect(lineCount("a\u2028b\u2029c")).toBe(3);
  });
});

describe("isMeasured", () => {
  it("measures source of every JavaScript and TypeScript kind, and no test file", () => {
    for (const path of [
      "a/b.ts",
      "a/b.tsx",
      "a/b.js",
      "a/b.mjs",
      "a/b.cjs",
      "a/testing/fake.ts",
      "apps/web/public/replays/helper.ts",
      "apps/web/public/replays/app/assets/index.ts",
      "apps/web/public/lib/t.ts",
      "a/b.TS",
      "a/b.Jsx",
    ])
      expect(isMeasured(path), path).toBe(true);
    for (const path of [
      "a/b.test.ts",
      "a/b.test.tsx",
      "a/b.test-d.ts",
      "a/b.TEST.TS",
      "a/b.integration.test.ts",
      "a/b.computer.test.ts",
      "apps/web/public/replays/app/assets/index-abc.js",
      "a/b.py",
      "a/b.json",
      "a/b.md",
    ])
      expect(isMeasured(path), path).toBe(false);
  });
});

describe("checkSizes", () => {
  const limit = FILE_SIZE_LIMIT;

  it("passes files at the limit and under it", () => {
    expect(checkSizes({ "a.ts": limit, "b.ts": 3 })).toEqual([]);
  });

  it("fails every file over the limit, in order", () => {
    expect(checkSizes({ "b.ts": limit + 1, "a.ts": 2000, "c.ts": limit })).toEqual([
      `a.ts: 2000 lines, over the ${limit}-line limit. Split it: move a part that stands on its own to a file of its own.`,
      `b.ts: ${limit + 1} lines, over the ${limit}-line limit. Split it: move a part that stands on its own to a file of its own.`,
    ]);
  });
});

describe("the file-size gate", () => {
  it("blocks CI's check job", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = ci.jobs.check.steps.map((step: { run?: string }) => step.run);
    expect(runs).toContain("bun run file-size");
  });

  it("is the script package.json names", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    // A committed .env, which Bun would load, could point git at another index.
    expect(manifest.scripts["file-size"]).toBe("bun --no-env-file scripts/file-size.ts");
  });

  // The whole script against a real git repository, so a file it stops finding, or a git call
  // that fails, fails here rather than passing every file as small.
  describe("run over a repository", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    const repo = (files: Record<string, string>, { git = true } = {}) => {
      const root = mkdtempSync(join(tmpdir(), "file-size-"));
      roots.push(root);
      // The script measures the repository it sits in, and finds its imports' packages beside it.
      cpSync("scripts", join(root, "scripts"), { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      if (git) execFileSync("git", ["init", "-q"], { cwd: root });
      for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
      return root;
    };
    const run = (root: string, ...flags: string[]) =>
      spawnSync("bun", [join(root, "scripts/file-size.ts"), ...flags], {
        cwd: root,
        encoding: "utf8",
      });
    const lines = (count: number) => "x\n".repeat(count);

    it("fails an untracked file over the limit, and passes once it is split", () => {
      const root = repo({ "big.ts": lines(FILE_SIZE_LIMIT + 1), "big.test.ts": lines(5000) });
      const failed = run(root);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(`big.ts: ${FILE_SIZE_LIMIT + 1} lines, over the`);
      expect(failed.stderr).not.toContain("big.test.ts");

      writeFileSync(join(root, "big.ts"), lines(FILE_SIZE_LIMIT));
      expect(run(root).status).toBe(0);
    });

    // A file removed from the working tree but still in the index is listed by git and gone from
    // disk; reading it would throw, and block every commit after an unstaged `rm`.
    it("skips a file deleted from disk but still in the index", () => {
      const root = repo({ "small.ts": lines(3) });
      execFileSync("git", ["add", "small.ts"], { cwd: root });
      rmSync(join(root, "small.ts"));
      expect(run(root).status).toBe(0);
    });

    // The pre-commit hook checks the next commit: what is staged, not what is on disk.
    it("measures git's index with --staged, not the working tree", () => {
      const root = repo({ "big.ts": lines(FILE_SIZE_LIMIT + 1) });
      execFileSync("git", ["add", "big.ts"], { cwd: root });
      writeFileSync(join(root, "big.ts"), lines(3));
      writeFileSync(join(root, "loose.ts"), lines(FILE_SIZE_LIMIT + 5));
      const staged = run(root, "--staged");
      expect(staged.status).toBe(1);
      expect(staged.stderr).toContain(`big.ts: ${FILE_SIZE_LIMIT + 1} lines`);
      expect(staged.stderr).not.toContain("loose.ts");
      expect(run(root, "--nope").status).toBe(2);
    });

    // git reads `:0:x.ts` as stage 0 of `x.ts`, so a file named `0:x.ts` must be read by its blob.
    it("reads a staged file whose name git could read as a stage, as itself", () => {
      const root = repo({ "0:x.ts": lines(FILE_SIZE_LIMIT + 1), "x.ts": lines(3) });
      execFileSync("git", ["add", "."], { cwd: root });
      const staged = run(root, "--staged");
      expect(staged.status).toBe(1);
      expect(staged.stderr).toContain(`0:x.ts: ${FILE_SIZE_LIMIT + 1} lines`);
    });

    // git refuses to commit while a merge has unmerged paths, so the index's conflict stages are no
    // commit's content; reading one would measure a side of the merge, not the result.
    it("skips an unmerged path with --staged", () => {
      const root = repo({ "x.ts": lines(3) });
      const git = (...args: string[]) =>
        spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
      git("add", ".");
      git("commit", "-qm", "base");
      git("checkout", "-qb", "big");
      writeFileSync(join(root, "x.ts"), lines(FILE_SIZE_LIMIT + 1));
      git("commit", "-qam", "big");
      git("checkout", "-q", "-");
      writeFileSync(join(root, "x.ts"), lines(4));
      git("commit", "-qam", "small");
      expect(git("merge", "-q", "big").status).not.toBe(0);
      expect(run(root, "--staged").status).toBe(0);
    });

    // A git call that listed nothing would pass every file as small.
    it("fails when git cannot list the files", () => {
      const root = repo({ "big.ts": lines(FILE_SIZE_LIMIT + 1) }, { git: false });
      const failed = run(root);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toMatch(/git ls-files .* exited/);
    });
  });
});
