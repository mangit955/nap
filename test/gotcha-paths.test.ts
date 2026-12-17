import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFiles } from "./agent-files.ts";
import { findDeadGotchaPaths, type GotchaFile } from "./gotcha-paths.ts";

const repoRoot = join(import.meta.dirname, "..");

/**
 * Names that read as paths but are not meant to resolve, each with why. Add one only for a name
 * the text itself presents as an example; a real file that moved gets its citation fixed.
 */
const ILLUSTRATIVE = new Map<string, string>([
  ["use-x.test.ts", "web.md's example of a test file's name, standing for any hook's"],
  ["app/__look/page.tsx", "web.md's example of a scratch page that 404s; it is meant not to exist"],
  ["bunfig.toml", "sandbox.md lists the install inputs a *project* may have, not this repo"],
  ["apps/api/.env", "each checkout's own secrets, gitignored; apps/api/.env.example is tracked"],
  ["apps/napbench/src/vision-judge.ts", "model.md says it is at tag napbench-v1, not on main"],
  ["anthropic", "model.md's OpenRouter namespace in a model id, `anthropic/…`, not a folder"],
  ["vendor", "sandbox.md's example of a folder in a user's project that git does not ignore"],
  ["core/streaming.js", "a file inside the installed `openai` package"],
  ["layout-router.js", "a file inside the installed `next` package"],
  ["client/components/app-router.js", "a file inside the installed `next` package"],
  ["PLAN.md", "AGENTS.md names it as archived at tag pre-slim-2026-12, not on main"],
  ["PROGRESS.md", "AGENTS.md names it as archived at tag pre-slim-2026-12, not on main"],
  ["NAPBENCH.md", "AGENTS.md names it as archived at tag pre-slim-2026-12, not on main"],
  [".nap/skills", "CONTEXT.md's skill folder in a user's project, not in this repo"],
  ["report.json", "CONTEXT.md's artefact a Harbor trial writes at run time"],
  ["trajectory.json", "CONTEXT.md's artefact a Harbor trial writes at run time"],
]);

/**
 * The gotchas, plus the other files that name code for an agent to act on: the agent files and the
 * glossary, which cite where a rule is enforced or a concept decided.
 */
function gotchaFiles(): GotchaFile[] {
  const gotchas = readdirSync(join(repoRoot, "docs/gotchas"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/gotchas/${name}`);
  return [...gotchas, ...agentFiles(trackedPaths()).agents, "CONTEXT.md"].map((path) => ({
    path,
    contents: readFileSync(join(repoRoot, path), "utf8"),
  }));
}

function trackedPaths(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "");
}

describe("every path a gotchas file names resolves", () => {
  it("holds across the real tree", () => {
    expect(findDeadGotchaPaths(gotchaFiles(), trackedPaths(), ILLUSTRATIVE)).toEqual([]);
  });

  it("actually reads gotchas that cite paths", () => {
    // Guards against the check going quiet because the folder or the listing came back empty.
    const files = gotchaFiles();
    expect(files.length).toBeGreaterThanOrEqual(14);
    const cited = files.flatMap((file) => [...file.contents.matchAll(/`(apps|packages)\/[^`]+`/g)]);
    expect(cited.length).toBeGreaterThanOrEqual(30);
  });

  it("allowlists only names that really are missing", () => {
    // An entry whose file came back, or was never missing, is a hole for a real rename to hide in.
    // Each is cited bare and as a folder, since a folder is allowlisted without its slash.
    const tracked = trackedPaths();
    const stale = [...ILLUSTRATIVE.keys()].filter(
      (name) =>
        findDeadGotchaPaths(
          [{ path: "x.md", contents: `\`${name}\` \`${name}/\`` }],
          tracked,
          new Map(),
        ).length === 0,
    );
    expect(stale).toEqual([]);
  });
});

describe("the checker", () => {
  const tracked = ["apps/web/src/glow/lit-box.tsx", "apps/api/src/boot.ts", "vitest.config.ts"];
  const check = (contents: string, allowed = new Map<string, string>()) =>
    findDeadGotchaPaths([{ path: "docs/gotchas/web.md", contents }], tracked, allowed).map(
      (dead) => dead.cited,
    );

  it("reports a repo-rooted path that is gone, with its line", () => {
    expect(
      findDeadGotchaPaths(
        [{ path: "docs/gotchas/web.md", contents: "a\nsee `apps/web/src/glow/morph-card.tsx`" }],
        tracked,
        new Map(),
      ),
    ).toEqual([
      { path: "docs/gotchas/web.md", line: 2, cited: "apps/web/src/glow/morph-card.tsx" },
    ]);
  });

  it("reports a deleted folder and a bare filename nothing ends with", () => {
    expect(check("`apps/web/src/liquid/` and `geometry.ts`")).toEqual([
      "apps/web/src/liquid",
      "geometry.ts",
    ]);
  });

  it("reports a shortened folder nothing ends with, as web.md once cited `liquid/`", () => {
    expect(check("`liquid/` `src/liquid/` `glow/` `src/glow/`")).toEqual(["liquid", "src/liquid"]);
  });

  it("accepts files, folders, suffixes and line references that resolve", () => {
    expect(
      check(
        "`apps/web/src/glow/` `lit-box.tsx` `src/boot.ts` `apps/api/src/boot.ts:42` `vitest.config.ts`",
      ),
    ).toEqual([]);
  });

  it("leaves routes, import specifiers, globs, placeholders and commands alone", () => {
    expect(
      check(
        "`POST /sessions/:id/turns` `@nap/shared/version` `hono/bun` `apps/web/src/**/*.css` " +
          "`<run-dir>/run.json` `bun run test` `./out.txt` `https://example.com/a.ts` " +
          "`.test.ts` `apps/web/node_modules/next/dist/docs/`",
      ),
    ).toEqual([]);
  });

  it("reads an ADR's number as the file it begins, and only that", () => {
    const adrs = ["docs/adr/0023-a-cancel-wakes-the-worker-and-the-row-decides.md"];
    const run = (contents: string) =>
      findDeadGotchaPaths([{ path: "a.md", contents }], adrs, new Map()).map((d) => d.cited);
    expect(run("`docs/adr/0023` `docs/adr/0099`")).toEqual(["docs/adr/0099"]);
  });

  it("skips an allowlisted name", () => {
    expect(check("`use-x.test.ts`", new Map([["use-x.test.ts", "an example"]]))).toEqual([]);
  });
});
