import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CitingFile,
  findDeadCitations,
  findUnusedMedia,
  isCheckedPath,
  MEDIA_DIR,
} from "./doc-links.ts";

const repoRoot = join(import.meta.dirname, "..");

function readTrackedFiles(): CitingFile[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((path) => isCheckedPath(path) && existsSync(join(repoRoot, path)))
    .map((path) => ({ path, contents: readFileSync(join(repoRoot, path), "utf8") }));
}

describe("every docs/ citation resolves", () => {
  it("holds across the real tree", () => {
    const dead = findDeadCitations(readTrackedFiles(), (path) => existsSync(join(repoRoot, path)));
    expect(dead).toEqual([]);
  });

  it("actually reads files that cite docs", () => {
    // Guards against the check going quiet because the file listing broke and returned nothing.
    const citing = readTrackedFiles().filter((file) =>
      /(?<![\w./-])docs\/\S+\.md/.test(file.contents),
    );
    expect(citing.length).toBeGreaterThanOrEqual(50);
  });
});

describe("docs/media holds only what a live file embeds", () => {
  it("holds across the real tree", () => {
    const media = execFileSync("git", ["ls-files", "-z", MEDIA_DIR], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
    expect(media.length).toBeGreaterThan(0);
    expect(findUnusedMedia(readTrackedFiles(), media)).toEqual([]);
  });

  it("reports a file nothing embeds, and passes one a README embeds by path or by URL", () => {
    const files = [
      { path: "README.md", contents: '<img src="docs/media/hero.png">' },
      {
        path: "docs/x.md",
        contents: "[film](https://cdn.jsdelivr.net/gh/mangit955/nap@main/docs/media/film.mp4)",
      },
    ];
    const media = ["docs/media/hero.png", "docs/media/film.mp4", "docs/media/stray.png"];
    expect(findUnusedMedia(files, media)).toEqual(["docs/media/stray.png"]);
  });

  it("does not count a mention in a file it does not check", () => {
    const files = [{ path: "docs/PLAN.md", contents: "docs/media/hero.png" }];
    expect(findUnusedMedia(files, ["docs/media/hero.png"])).toEqual(["docs/media/hero.png"]);
  });
});

describe("the checker catches a dead citation", () => {
  const only =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);

  it("reports a citation in a code comment, with its line", () => {
    const dead = findDeadCitations(
      [{ path: "apps/web/src/app/globals.css", contents: "a\n/* see `docs/GOTCHAS.md` */" }],
      only("docs/gotchas/web.md"),
    );
    expect(dead).toEqual([
      { path: "apps/web/src/app/globals.css", line: 2, cited: "docs/GOTCHAS.md" },
    ]);
  });

  it("checks images, reports and pages too, not only Markdown", () => {
    const files = [
      { path: "README.md", contents: '<img src="docs/assets/hero.png" alt="">' },
      {
        path: "docs/run.md",
        contents: "![frame](assets/frame.png?raw=true) and `docs/r.report.json`",
      },
      { path: "apps/web/src/a.ts", contents: "// see docs/mockup.html" },
    ];
    expect(findDeadCitations(files, only())).toEqual([
      { path: "README.md", line: 1, cited: "docs/assets/hero.png" },
      { path: "docs/run.md", line: 1, cited: "docs/r.report.json" },
      { path: "docs/run.md", line: 1, cited: "docs/assets/frame.png" },
      { path: "apps/web/src/a.ts", line: 1, cited: "docs/mockup.html" },
    ]);
  });

  it("resolves a fixture code climbs to with ../ from its own folder", () => {
    const files = [
      {
        path: "packages/agent/src/a.test.ts",
        contents: 'new URL("../../../docs/research/spike/run.log", import.meta.url)',
      },
    ];
    expect(findDeadCitations(files, only())).toEqual([
      { path: "packages/agent/src/a.test.ts", line: 1, cited: "docs/research/spike/run.log" },
    ]);
  });

  it("reads a link with a title, and a page in docs/, but not an app's own page", () => {
    const files = [
      { path: "docs/gotchas/web.md", contents: '![x](../assets/a.png "the frame")' },
      { path: "docs/mockup.html", contents: "<img src='assets/b.png'>" },
      { path: "apps/web/src/testing/x/index.html", contents: '<script src="./main.js">' },
    ];
    expect(findDeadCitations(files, only())).toEqual([
      { path: "docs/gotchas/web.md", line: 1, cited: "docs/assets/a.png" },
      { path: "docs/mockup.html", line: 1, cited: "docs/assets/b.png" },
    ]);
  });

  it("checks a link to a file on this repository's main by URL", () => {
    const files = [
      {
        path: "README.md",
        contents: "[film](https://cdn.jsdelivr.net/gh/mangit955/nap@main/docs/assets/film.mp4)",
      },
    ];
    expect(findDeadCitations(files, only())).toEqual([
      { path: "README.md", line: 1, cited: "docs/assets/film.mp4" },
    ]);
  });

  it("reads a link to an archived file by its URL, not by the path its text names", () => {
    const files = [
      {
        path: "CONTEXT.md",
        contents:
          "[`docs/NAPBENCH.md`](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/NAPBENCH.md)",
      },
    ];
    expect(findDeadCitations(files, only())).toEqual([]);
  });

  it("passes a citation that resolves", () => {
    const files = [{ path: "CLAUDE.md", contents: "Read `docs/gotchas/web.md` first." }];
    expect(findDeadCitations(files, only("docs/gotchas/web.md"))).toEqual([]);
  });

  it("ignores paths that only end in docs/, like a package's own", () => {
    const files = [
      { path: "apps/web/src/a.tsx", contents: "// node_modules/next/dist/docs/01-app/page.md" },
    ];
    expect(findDeadCitations(files, only())).toEqual([]);
  });

  it("leaves historical records as written", () => {
    const files = [{ path: "docs/PLAN.md", contents: "docs/GOTCHAS.md" }];
    expect(findDeadCitations(files, only())).toEqual([]);
  });

  it("resolves a Markdown link from its own folder, so text moved down a level is caught", () => {
    const moved = [{ path: "docs/gotchas/model.md", contents: "see [compaction](compaction.md)" }];
    expect(findDeadCitations(moved, only("docs/compaction.md"))).toEqual([
      { path: "docs/gotchas/model.md", line: 1, cited: "docs/gotchas/compaction.md" },
    ]);
    const fixed = [{ path: "docs/gotchas/model.md", contents: "see [it](../compaction.md#d4)" }];
    expect(findDeadCitations(fixed, only("docs/compaction.md"))).toEqual([]);
  });

  it("leaves web links and site paths to the browser", () => {
    const files = [
      { path: "docs/DEPLOY.md", contents: "[a](https://render.com/docs/x.md) [b](/docs/x.md)" },
    ];
    expect(findDeadCitations(files, only())).toEqual([]);
  });

  it("still checks an ADR, whose links are kept current", () => {
    const files = [{ path: "docs/adr/0030-x.md", contents: "now in `docs/GOTCHAS.md`." }];
    expect(findDeadCitations(files, only())).toHaveLength(1);
  });
});
