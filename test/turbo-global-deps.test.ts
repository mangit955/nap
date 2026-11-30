/**
 * Every root config a workspace's tsconfig extends must be in turbo.json's `globalDependencies`.
 *
 * turbo hashes only the files inside each package. A package tsconfig that extends
 * `../../tsconfig.base.json` reads a file turbo never hashed, so after an edit there, `bun run
 * typecheck` replayed every package from cache and stayed green while CI, cold, went red. A file
 * listed in `globalDependencies` is part of every task's hash, which turns that edit into a rerun.
 *
 * Only relative `extends` are followed. One that names a package resolves into node_modules, and
 * turbo already hashes the lockfile that pins it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const repoRoot = join(import.meta.dirname, "..");

const Tsconfig = z.object({ extends: z.union([z.string(), z.array(z.string())]).optional() });
type Tsconfig = z.infer<typeof Tsconfig>;
const TurboJson = z.object({ globalDependencies: z.array(z.string()).optional() });
type ReadConfig = (path: string) => Tsconfig | undefined;

/**
 * tsconfig files are JSONC. The installed TypeScript is the native compiler, which has no JS API
 * to parse them with, so comments and trailing commas are stripped here, outside strings.
 */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const end = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(i))?.[0] ?? char;
      out += end;
      i += end.length - 1;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      // -1 would restart the scan at the same comment and never finish.
      if (close === -1) throw new SyntaxError("unterminated block comment");
      i = close + 1;
    } else if (char === "}" || char === "]") {
      // Only here, outside every string, is a comma before a closer a trailing comma.
      out = `${out.replace(/,(\s*)$/, "$1")}${char}`;
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}

function readTsconfig(path: string): Tsconfig {
  return Tsconfig.parse(parseJsonc(readFileSync(path, "utf8")));
}

/** Repo-relative paths of every config outside `workspaceDir` that its tsconfig reaches. */
function outsideConfigs(root: string, workspaceDir: string, read: ReadConfig): string[] {
  const found: string[] = [];
  const pending = [join(root, workspaceDir, "tsconfig.json")];
  const seen = new Set<string>();
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    const repoPath = relative(root, path);
    if (!repoPath.startsWith(`${workspaceDir}/`)) found.push(repoPath);
    const config = read(path);
    const targets = config?.extends === undefined ? [] : [config.extends].flat();
    for (const target of targets) {
      if (target.startsWith(".")) pending.push(resolve(dirname(path), target));
    }
  }
  return found.sort();
}

function missingGlobalDependencies(
  root: string,
  workspaceDirs: readonly string[],
  globalDependencies: readonly string[],
  read: ReadConfig,
): { workspace: string; config: string }[] {
  const listed = new Set(globalDependencies);
  return workspaceDirs.flatMap((workspace) =>
    outsideConfigs(root, workspace, read)
      .filter((config) => !listed.has(config))
      .map((config) => ({ workspace, config })),
  );
}

describe("reading a tsconfig as JSONC", () => {
  it("drops comments and trailing commas but keeps comment markers inside strings", () => {
    const text = '{\n  // line\n  "extends": "./a//b/*c*/.json", /* block */\n  "x": [1,],\n}';
    expect(parseJsonc(text)).toEqual({ extends: "./a//b/*c*/.json", x: [1] });
  });

  it("leaves a comma before a closer inside a string alone", () => {
    expect(parseJsonc('{"x": "path, }", "y": ["a, ]",],}')).toEqual({ x: "path, }", y: ["a, ]"] });
  });

  it("rejects an unterminated block comment rather than scanning forever", () => {
    expect(() => parseJsonc('{ /* open "a": 1 }')).toThrow(SyntaxError);
  });
});

describe("finding root configs turbo does not hash", () => {
  const configs: Record<string, { extends?: string | string[] }> = {
    "/r/packages/a/tsconfig.json": { extends: "../../tsconfig.base.json" },
    "/r/packages/b/tsconfig.json": { extends: ["./tsconfig.local.json", "@tsconfig/node22"] },
    "/r/packages/b/tsconfig.local.json": { extends: "../../tsconfig.strict.json" },
    "/r/tsconfig.strict.json": { extends: "./tsconfig.base.json" },
    "/r/tsconfig.base.json": {},
  };
  const read: ReadConfig = (path) => configs[path];

  it("reports a root base that is not listed", () => {
    expect(missingGlobalDependencies("/r", ["packages/a"], [], read)).toEqual([
      { workspace: "packages/a", config: "tsconfig.base.json" },
    ]);
  });

  it("follows the chain through the workspace's own configs and beyond the first root file", () => {
    expect(missingGlobalDependencies("/r", ["packages/b"], ["tsconfig.strict.json"], read)).toEqual(
      [{ workspace: "packages/b", config: "tsconfig.base.json" }],
    );
  });

  it("accepts a workspace whose root configs are all listed", () => {
    expect(
      missingGlobalDependencies(
        "/r",
        ["packages/a", "packages/b"],
        ["tsconfig.base.json", "tsconfig.strict.json"],
        read,
      ),
    ).toEqual([]);
  });
});

describe("turbo.json", () => {
  it("lists every root config a workspace tsconfig extends in globalDependencies", () => {
    const turbo = TurboJson.parse(parseJsonc(readFileSync(join(repoRoot, "turbo.json"), "utf8")));
    const workspaces = ["apps", "packages"].flatMap((group) =>
      readdirSync(join(repoRoot, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${group}/${entry.name}`)
        .filter((dir) => existsSync(join(repoRoot, dir, "tsconfig.json"))),
    );
    expect(workspaces.length).toBeGreaterThan(0);
    expect(
      missingGlobalDependencies(repoRoot, workspaces, turbo.globalDependencies ?? [], readTsconfig),
    ).toEqual([]);
  });
});
