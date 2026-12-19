import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoFiles } from "../scripts/source-files.ts";
import { repoSources, workspaceDirs } from "./repo-files.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nap-repo-files-"));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

describe("repoFiles", () => {
  it("lists tracked and new files but not a folder git ignores, such as a deleted package's leftovers", () => {
    const root = repo({
      ".gitignore": "node_modules/\n.turbo/\n",
      "packages/kept/package.json": "{}",
      "packages/kept/src/a.ts": "",
    });
    execFileSync("git", ["add", "-A"], { cwd: root });
    writeFileSync(join(root, "packages/kept/src/new.ts"), "");
    mkdirSync(join(root, "packages/gone/node_modules/x"), { recursive: true });
    writeFileSync(join(root, "packages/gone/node_modules/x/index.js"), "");
    mkdirSync(join(root, "packages/gone/.turbo"));
    writeFileSync(join(root, "packages/gone/.turbo/log"), "");

    expect(repoFiles(root).sort()).toEqual([
      ".gitignore",
      "packages/kept/package.json",
      "packages/kept/src/a.ts",
      "packages/kept/src/new.ts",
    ]);
  });

  it("leaves out a file deleted from disk but still in the index", () => {
    const root = repo({ "a.ts": "", "b.ts": "" });
    execFileSync("git", ["add", "-A"], { cwd: root });
    rmSync(join(root, "b.ts"));
    expect(repoFiles(root)).toEqual(["a.ts"]);
  });

  it("throws outside a repository rather than listing nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "nap-repo-files-"));
    roots.push(root);
    expect(() => repoFiles(root)).toThrow(/git ls-files/);
  });
});

describe("repoSources", () => {
  it("reads the files a test keeps, by repo-relative path", () => {
    const root = repo({ "src/a.ts": "a", "src/b.md": "b", "src/c.ts": "c" });
    expect(
      repoSources(root, (path) => path.endsWith(".ts")).sort((x, y) =>
        x.path.localeCompare(y.path),
      ),
    ).toEqual([
      { path: "src/a.ts", contents: "a" },
      { path: "src/c.ts", contents: "c" },
    ]);
  });
});

describe("workspaceDirs", () => {
  it("names each packages/ or apps/ folder holding a package.json, and nothing nested deeper", () => {
    expect(
      workspaceDirs([
        "apps/web/package.json",
        "packages/db/package.json",
        "packages/db/src/x.ts",
        "packages/sandbox/template/package.json",
        "package.json",
        "harbor/package.json",
      ]),
    ).toEqual(["apps/web", "packages/db"]);
  });
});
