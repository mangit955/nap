import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  COMPLEXITY_LIMIT,
  checkComplexity,
  configProblems,
  nameAt,
  namedFunctions,
  nestedConfigs,
  numberRepeats,
  type Offender,
  RULE,
  readBiomeReport,
  suppressions,
  utf16Column,
} from "../scripts/complexity.ts";
import { isMeasured } from "../scripts/source-files.ts";

const diagnostic = (path: string, line: number, column: number, score: number, max = 15) => ({
  severity: "info",
  message: `Excessive complexity of ${score} detected (max: ${max}).`,
  category: `lint/${RULE}`,
  location: { path, start: { line, column }, end: { line, column: column + 3 } },
  advices: [],
});
const report = (diagnostics: unknown[], infos = diagnostics.length) =>
  JSON.stringify({ summary: { infos, diagnosticsNotPrinted: 0 }, diagnostics });

describe("readBiomeReport", () => {
  it("reads each diagnostic as a file, a 0-based column and a score", () => {
    expect(readBiomeReport(report([diagnostic("a/b.ts", 3, 10, 24)]))).toEqual([
      { file: "a/b.ts", at: { line: 3, column: 9 }, score: 24 },
    ]);
  });

  // Biome calls its JSON reporter experimental: a shape this does not know would otherwise read as
  // no offenders, and the gate would pass while checking nothing.
  it("refuses a report it cannot read whole", () => {
    expect(() => readBiomeReport(JSON.stringify({ diagnostics: [] }))).toThrow();
    expect(() => readBiomeReport(report([diagnostic("a.ts", 1, 1, 20)], 2))).toThrow(/count/);
    expect(() =>
      readBiomeReport(report([{ ...diagnostic("a.ts", 1, 1, 20), category: "parse" }])),
    ).toThrow(/unexpected/);
    expect(() =>
      readBiomeReport(JSON.stringify({ summary: { infos: 0, diagnosticsNotPrinted: 3 } })),
    ).toThrow();
  });

  it("refuses a report measured against another limit", () => {
    expect(() => readBiomeReport(report([diagnostic("a.ts", 1, 1, 30, 25)]))).toThrow(/25/);
  });
});

describe("namedFunctions and nameAt", () => {
  const source = [
    "export function outer() {", // 1
    "  const inner = (a: number) => a;", // 2
    "  items.map((item) => item);", // 3
    "  return () => 1;", // 4
    "}", // 5
    "class Store {", // 6
    "  #create() {}", // 7
    "  get size() { return 1; }", // 8
    "}", // 9
    'app.get("/sessions/:id", async (c) => c);', // 10
    "const table = { run: () => 1, stop() {} };", // 11
    "(async () => {})();", // 12
    "state?.jobs.map((job) => job);", // 13
    "export default function () {}", // 14
  ].join("\n");
  const functions = namedFunctions(source, "a.ts");
  const at = (line: number, column: number) => nameAt(functions, { line, column });

  it("names a function by itself, or by the place it sits, inside the ones it sits in", () => {
    expect(at(1, 16)).toBe("outer");
    expect(at(2, 28)).toBe("outer > inner");
    expect(at(3, 20)).toBe("outer > items.map(…)");
    expect(at(4, 12)).toBe("outer > returned");
    expect(at(7, 2)).toBe("Store > #create");
    expect(at(8, 6)).toBe("Store > size");
    expect(at(10, 36)).toBe('app.get("/sessions/:id")');
    expect(at(11, 23)).toBe("run");
    expect(at(11, 30)).toBe("stop");
    expect(at(12, 10)).toBe("iife");
    expect(at(13, 23)).toBe("state?.jobs.map(…)");
    expect(at(14, 16)).toBe("default");
  });

  it("names nothing outside every function", () => {
    expect(at(6, 0)).toBeUndefined();
  });

  it("reads JSX in .tsx, and names a handler by its attribute", () => {
    const jsx = "export function List() {\n  return <a onClick={() => go()}>x</a>;\n}";
    const named = namedFunctions(jsx, "a.tsx");
    expect(nameAt(named, { line: 2, column: 25 })).toBe("List > onClick");
  });
});

describe("namedFunctions over every kind of file", () => {
  // `<T>x` is a cast in .ts and .mts, and an element in .tsx; a wrong pick throws.
  it("reads TypeScript casts in .ts, .mts and .cts, and JSX in .tsx, .js and .mjs", () => {
    const cast = "export const f = (x: unknown) => <string>x;";
    for (const path of ["a.ts", "a.mts", "a.cts"])
      expect(
        namedFunctions(cast, path).map(({ name }) => name),
        path,
      ).toEqual(["f"]);
    const element = "export const f = () => <a />;";
    for (const path of ["a.tsx", "a.js", "a.mjs"])
      expect(
        namedFunctions(element, path).map(({ name }) => name),
        path,
      ).toEqual(["f"]);
  });
});

describe("utf16Column", () => {
  // Biome counts a line's characters by code point, Babel by UTF-16 unit: an emoji is one and two.
  it("turns a code-point column into a UTF-16 one", () => {
    const source = 'const a = 1;\nconst s = "😀😀", f = () => 0;';
    expect(utf16Column(source, { line: 2, column: 22 })).toEqual({ line: 2, column: 24 });
    expect(utf16Column(source, { line: 1, column: 6 })).toEqual({ line: 1, column: 6 });
  });
});

describe("suppressions", () => {
  it("finds a biome-ignore of any form that covers the rule, its group or all of lint", () => {
    const source = [
      `// biome-ignore lint/${RULE}: tangled`,
      "// biome-ignore-all lint/complexity: whole file",
      "/** biome-ignore-start lint: everything */",
      `// biome-ignore lint/style/noNonNullAssertion lint/${RULE}: two rules`,
      "// biome-ignore lint/suspicious/noExplicitAny: another rule",
      "// biome-ignore lint/complexity/useLiteralKeys: another complexity rule",
      "// biome-ignore format: not lint",
    ].join("\n");
    expect(suppressions(source)).toEqual([1, 2, 3, 4]);
  });
});

describe("configProblems", () => {
  it("passes the repo's own biome.json, and a rule switched off, which --only overrides", () => {
    expect(configProblems(JSON.parse(readFileSync("biome.json", "utf8")))).toEqual([]);
    expect(configProblems({ linter: { rules: { complexity: "off" } } })).toEqual([]);
  });

  it("fails each setting that could hide a function from the rule", () => {
    const limit = { level: "info", options: { maxAllowedComplexity: 100 } };
    const found = (config: object) => configProblems(config).map((line) => line.split(",")[0]);
    expect(
      found({
        overrides: [{ linter: { rules: { complexity: { [RULE.split("/")[1] ?? ""]: limit } } } }],
      }),
    ).toEqual(["biome.json names the rule"]);
    expect(found({ linter: { includes: ["**", "!a.ts"] } })).toEqual([
      "biome.json sets linter.includes",
    ]);
    expect(
      found({
        overrides: [
          { includes: ["a.ts"], linter: { enabled: false } },
          { linter: { includes: [] } },
        ],
      }),
    ).toEqual([
      "biome.json turns the linter off in an override",
      "biome.json sets linter.includes in an override",
    ]);
  });
});

describe("nestedConfigs", () => {
  it("finds a Biome configuration in any folder above a measured file, and not the root's", () => {
    const present = new Set([
      "biome.json",
      "packages/a/biome.jsonc",
      "packages/a/src/x/biome.json",
    ]);
    expect(
      nestedConfigs(["packages/a/src/x/y.ts", "packages/a/z.ts", "apps/b.ts", "top.ts"], (path) =>
        present.has(path),
      ).map((line) => line.split(":")[0]),
    ).toEqual(["packages/a/biome.jsonc", "packages/a/src/x/biome.json"]);
    expect(nestedConfigs(["top.ts"], (path) => present.has(path))).toEqual([]);
  });
});

describe("numberRepeats", () => {
  it("tells two functions of one file with one name apart by order", () => {
    const offender = (file: string, line: number): Offender => ({
      file,
      name: "run",
      line,
      score: 20,
    });
    expect(
      numberRepeats([offender("a.ts", 1), offender("a.ts", 9), offender("b.ts", 2)]).map(
        ({ file, name }) => `${file} ${name}`,
      ),
    ).toEqual(["a.ts run", "a.ts run #2", "b.ts run"]);
  });
});

describe("checkComplexity", () => {
  const offender = (file: string, name: string, score: number): Offender => ({
    file,
    name,
    line: 7,
    score,
  });

  it("passes when every function over the limit is listed at its score", () => {
    expect(checkComplexity([offender("a.ts", "run", 30)], { "a.ts": { run: 30 } })).toEqual([]);
  });

  it("fails a new function over the limit, even beside one that improved", () => {
    expect(
      checkComplexity([offender("a.ts", "run", 20), offender("b.ts", "fresh", 22)], {
        "a.ts": { run: 20 },
      }),
    ).toEqual([
      `b.ts:7 fresh: complexity 22, over the ${COMPLEXITY_LIMIT} limit. Simplify it; never add it to complexity-allowance.json.`,
    ]);
  });

  it("fails a listed function that got worse", () => {
    expect(checkComplexity([offender("a.ts", "run", 31)], { "a.ts": { run: 30 } })).toEqual([
      "a.ts:7 run: complexity 31, 30 allowed. It may only fall: move the new branching into a function of its own.",
    ]);
  });

  it("fails an improvement the allowance does not record: lower, under the limit, or gone", () => {
    expect(
      checkComplexity([offender("a.ts", "run", 25)], {
        "a.ts": { run: 30, gone: 18 },
        "b.ts": { simple: 40 },
      }),
    ).toEqual([
      "a.ts gone: no longer over 15, or gone. Remove it from complexity-allowance.json.",
      "a.ts:7 run: complexity 25, 30 allowed. Lower it to 25 in complexity-allowance.json.",
      "b.ts simple: no longer over 15, or gone. Remove it from complexity-allowance.json.",
    ]);
  });

  // A rename or a move is not a new tangle; saying so keeps the fix to moving the entry.
  it("names a function renamed in its file, or moved with its name, at the same score", () => {
    expect(
      checkComplexity([offender("a.ts", "start", 30), offender("c.ts", "move", 18)], {
        "a.ts": { run: 30 },
        "b.ts": { move: 18 },
      }),
    ).toEqual([
      "a.ts:7 start: complexity 30, the score of a.ts run, which went. If it is that function renamed or moved, rename its entry in complexity-allowance.json; if it is new, simplify it.",
      "c.ts:7 move: complexity 18, the score of b.ts move, which went. If it is that function renamed or moved, rename its entry in complexity-allowance.json; if it is new, simplify it.",
    ]);
  });

  it("matches one gone entry to one new function at most", () => {
    const problems = checkComplexity(
      [offender("a.ts", "start", 30), offender("a.ts", "begin", 30)],
      { "a.ts": { run: 30 } },
    );
    expect(problems.filter((line) => line.includes("the score of a.ts run"))).toHaveLength(1);
    expect(problems.filter((line) => line.includes("over the 15 limit"))).toHaveLength(1);
  });
});

describe("the complexity gate", () => {
  it("blocks CI's check job", () => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = ci.jobs.check.steps.map((step: { run?: string }) => step.run);
    expect(runs).toContain("bun run complexity");
  });

  it("is the script package.json names, and its allowance lists only measured functions", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.scripts.complexity).toBe("bun scripts/complexity.ts");
    const allowance = JSON.parse(readFileSync("complexity-allowance.json", "utf8"));
    for (const [path, names] of Object.entries<Record<string, number>>(allowance)) {
      expect(isMeasured(path), path).toBe(true);
      for (const [name, score] of Object.entries(names))
        expect(score, `${path} ${name}`).toBeGreaterThan(COMPLEXITY_LIMIT);
    }
  });

  // The whole script, Biome included, over a directory of its own, so a report it stops reading or
  // a function it stops finding fails here rather than passing everything.
  describe("run over a directory", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    // Each `if` scores one more than the one it sits in: six deep is 1+2+…+6 = 21.
    const nested = (depth: number) =>
      `export function tangled(a: boolean) {\n${"if (a) {".repeat(depth)}${"}".repeat(depth)}\n}\n`;
    const setUp = (allowance: object) => {
      const root = mkdtempSync(join(tmpdir(), "complexity-"));
      roots.push(root);
      cpSync("scripts", join(root, "scripts"), { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      // Suppressions are looked for in the files git lists.
      execFileSync("git", ["init", "-q"], { cwd: root });
      // The copied scripts have tangles of their own, which are not what this is about. Like the
      // repo's, it reads .gitignore.
      writeFileSync(
        join(root, "biome.json"),
        JSON.stringify({
          vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
          files: { includes: ["**", "!scripts"] },
        }),
      );
      writeFileSync(join(root, "a.ts"), nested(6));
      // A test file over the limit is not measured.
      writeFileSync(join(root, "a.test.ts"), nested(8));
      writeFileSync(join(root, "complexity-allowance.json"), JSON.stringify(allowance));
      return root;
    };
    const run = (root: string) =>
      spawnSync("bun", [join(root, "scripts/complexity.ts")], { cwd: root, encoding: "utf8" });

    it("fails a new tangle, a worse one and an unrecorded improvement, and passes a match", () => {
      const root = setUp({});
      const added = run(root);
      expect(added.status).toBe(1);
      expect(added.stderr).toContain("a.ts:1 tangled: complexity 21, over the 15 limit.");
      expect(added.stderr).not.toContain("a.test.ts");

      writeFileSync(join(root, "complexity-allowance.json"), '{"a.ts":{"tangled":21}}');
      expect(run(root).status).toBe(0);

      writeFileSync(join(root, "a.ts"), nested(7));
      expect(run(root).stderr).toContain("a.ts:1 tangled: complexity 28, 21 allowed. It may only");

      writeFileSync(join(root, "a.ts"), nested(3));
      expect(run(root).stderr).toContain("a.ts tangled: no longer over 15, or gone.");

      // A tracked file .gitignore matches is measured all the same: git lists it, so Biome reads it.
      writeFileSync(join(root, "a.ts"), nested(6));
      writeFileSync(join(root, ".gitignore"), "a.ts\n");
      execFileSync("git", ["add", "-f", "a.ts"], { cwd: root });
      expect(run(root).status).toBe(0);
      writeFileSync(join(root, "a.ts"), nested(7));
      expect(run(root).stderr).toContain("a.ts:1 tangled: complexity 28, 21 allowed.");

      // A nested configuration that turns the linter off hides the tangle; it is what fails.
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "sub/b.ts"), nested(6));
      writeFileSync(
        join(root, "sub/biome.json"),
        '{"root":false,"extends":"//","linter":{"enabled":false}}',
      );
      writeFileSync(join(root, "a.ts"), nested(6));
      const nestedRun = run(root);
      expect(nestedRun.status).toBe(1);
      expect(nestedRun.stderr).toContain("sub/biome.json: a Biome configuration below the root's");
      expect(nestedRun.stderr).not.toContain("a.ts:1");
      rmSync(join(root, "sub"), { recursive: true });

      // Hidden from Biome, the tangle reads as gone; the suppression itself is what fails.
      writeFileSync(join(root, "a.ts"), `// biome-ignore lint/${RULE}: x\n${nested(6)}`);
      const hidden = run(root);
      expect(hidden.status).toBe(1);
      expect(hidden.stderr).toContain(`a.ts:1: a biome-ignore that covers ${RULE}.`);
    });
  });
});
