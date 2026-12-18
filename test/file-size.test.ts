import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  explain,
  FILE_SIZE_LIMIT,
  isMeasured,
  lineCount,
  oversized,
} from "../scripts/file-size.ts";
import { compareToAllowance } from "../scripts/unused-code.ts";

describe("lineCount", () => {
  it("counts lines as wc -l does, and a last line with no newline too", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\nb\n")).toBe(2);
    expect(lineCount("a\nb")).toBe(2);
    expect(lineCount("\n\n")).toBe(2);
  });
});

describe("isMeasured", () => {
  it("measures source of every JavaScript and TypeScript kind, and no test file", () => {
    for (const path of ["a/b.ts", "a/b.tsx", "a/b.js", "a/b.mjs", "a/b.cjs", "a/testing/fake.ts"])
      expect(isMeasured(path), path).toBe(true);
    for (const path of [
      "a/b.test.ts",
      "a/b.test.tsx",
      "a/b.test-d.ts",
      "a/b.integration.test.ts",
      "a/b.computer.test.ts",
      "a/b.py",
      "a/b.json",
      "a/b.md",
    ])
      expect(isMeasured(path), path).toBe(false);
  });
});

describe("oversized and explain", () => {
  const limit = FILE_SIZE_LIMIT;
  const check = (lines: Record<string, number>, allowance: Record<string, number>) =>
    explain(compareToAllowance(oversized(lines), allowance), lines);

  it("passes when every file over the limit is listed at its count", () => {
    expect(
      check({ "a.ts": limit + 5, "b.ts": limit, "c.test.ts": 5000 }, { "a.ts": limit + 5 }),
    ).toEqual([]);
  });

  it("fails a new file over the limit", () => {
    expect(check({ "a.ts": limit + 1 }, {})).toEqual([
      `a.ts: ${limit + 1} lines, over the ${limit}-line limit. Split it; never add it to file-size-allowance.json.`,
    ]);
  });

  it("fails a listed file that grew", () => {
    expect(check({ "a.ts": 900 }, { "a.ts": 850 })).toEqual([
      "a.ts: 900 lines, 850 allowed. It may only shrink: move the new code to another file.",
    ]);
  });

  it("fails a shrink the allowance does not record: smaller, under the limit, or gone", () => {
    expect(check({ "a.ts": 840, "b.ts": 300 }, { "a.ts": 850, "b.ts": 900, "c.ts": 1000 })).toEqual(
      [
        "a.ts: 840 lines, 850 allowed. Lower it to 840 in file-size-allowance.json.",
        "b.ts: 300 lines, under the limit now. Remove it from file-size-allowance.json.",
        "c.ts: gone. Remove it from file-size-allowance.json.",
      ],
    );
  });
});

describe("the file-size gate", () => {
  it("blocks CI's check job", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = ci.jobs.check.steps.map((step: { run?: string }) => step.run);
    expect(runs).toContain("bun run file-size");
  });

  it("is the script package.json names, and its allowance lists only measured files", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.scripts["file-size"]).toBe("bun scripts/file-size.ts");
    const allowance = JSON.parse(readFileSync("file-size-allowance.json", "utf8"));
    for (const [path, lines] of Object.entries(allowance)) {
      expect(isMeasured(path), path).toBe(true);
      expect(lines, path).toBeGreaterThan(FILE_SIZE_LIMIT);
    }
  });

  // The whole script against a real git repository, so an allowance it stops reading, a file it
  // stops finding, or a git call that fails, fails here rather than passing every file as small.
  describe("run over a repository", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    const repo = (
      files: Record<string, string>,
      allowance: Record<string, number>,
      { git = true } = {},
    ) => {
      const root = mkdtempSync(join(tmpdir(), "file-size-"));
      roots.push(root);
      // The script measures the repository it sits in, and finds zod beside it.
      cpSync("scripts", join(root, "scripts"), { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      if (git) execFileSync("git", ["init", "-q"], { cwd: root });
      for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
      writeFileSync(join(root, "file-size-allowance.json"), JSON.stringify(allowance));
      return root;
    };
    const run = (root: string) =>
      spawnSync("bun", [join(root, "scripts/file-size.ts")], { cwd: root, encoding: "utf8" });
    const lines = (count: number) => "x\n".repeat(count);

    it("passes a listed file at its count, and fails an untracked one nobody listed", () => {
      const root = repo({ "big.ts": lines(FILE_SIZE_LIMIT + 1), "big.test.ts": lines(5000) }, {});
      const failed = run(root);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(`big.ts: ${FILE_SIZE_LIMIT + 1} lines, over the`);
      expect(failed.stderr).not.toContain("big.test.ts");

      writeFileSync(
        join(root, "file-size-allowance.json"),
        JSON.stringify({ "big.ts": FILE_SIZE_LIMIT + 1 }),
      );
      expect(run(root).status).toBe(0);
    });

    // A file removed from the working tree but still in the index is listed by git and gone from
    // disk; reading it would throw, and block every commit after an unstaged `rm`.
    it("counts a file deleted from disk but still in the index as gone, not as an error", () => {
      const root = repo(
        { "small.ts": lines(3), "big.ts": lines(FILE_SIZE_LIMIT + 1) },
        {
          "big.ts": FILE_SIZE_LIMIT + 1,
        },
      );
      execFileSync("git", ["add", "small.ts", "big.ts"], { cwd: root });
      rmSync(join(root, "small.ts"));
      expect(run(root).status).toBe(0);

      rmSync(join(root, "big.ts"));
      const gone = run(root);
      expect(gone.status).toBe(1);
      expect(gone.stderr).toContain("big.ts: gone.");
    });

    // With an empty allowance, a git call that listed nothing would pass every file as small.
    it("fails when git cannot list the files", () => {
      const root = repo({ "big.ts": lines(FILE_SIZE_LIMIT + 1) }, {}, { git: false });
      const failed = run(root);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("git ls-files exited");
    });
  });
});
