import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  COMPLEXITY_LIMIT,
  checkComplexity,
  lowerAllowance,
  nameAt,
  namedFunctions,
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

  // Two calls of one hook in one component are two slots, told apart by what each makes.
  it("leads a callback's name with the variable its call's result is assigned to", () => {
    const hooks = [
      "export function List() {",
      "  const open = useCallback(() => 1, []);",
      "  const close = useCallback(() => 2, []);",
      "  const [state] = useState(() => 3);",
      "}",
    ].join("\n");
    const named = namedFunctions(hooks, "a.tsx");
    expect(nameAt(named, { line: 2, column: 28 })).toBe("List > open = useCallback(…)");
    expect(nameAt(named, { line: 3, column: 29 })).toBe("List > close = useCallback(…)");
    expect(nameAt(named, { line: 4, column: 27 })).toBe("List > useState(…)");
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
    for (const path of ["a.ts", "a.mts", "a.cts", "a.TS"])
      expect(
        namedFunctions(cast, path).map(({ name }) => name),
        path,
      ).toEqual(["f"]);
    const element = "export const f = () => <a />;";
    for (const path of ["a.tsx", "a.js", "a.mjs", "a.TSX"])
      expect(
        namedFunctions(element, path).map(({ name }) => name),
        path,
      ).toEqual(["f"]);
  });

  // Biome scores these; a parser that refused them would stop the gate on an honest file.
  it("reads decorators and auto-accessors, in TypeScript and JavaScript", () => {
    const decorated = "@sealed class A { @log() m() {} accessor n = () => 1; }";
    for (const path of ["a.ts", "a.tsx", "a.js"])
      expect(
        namedFunctions(decorated, path).map(({ name }) => name),
        path,
      ).toEqual(["A > m", "A > n"]);
  });
});

describe("utf16Column", () => {
  // Biome counts a line's characters by code point, Babel by UTF-16 unit: an emoji is one and two.
  it("turns a code-point column into a UTF-16 one", () => {
    const source = 'const a = 1;\nconst s = "😀😀", f = () => 0;';
    expect(utf16Column(source, { line: 2, column: 22 })).toEqual({ line: 2, column: 24 });
    expect(utf16Column(source, { line: 1, column: 6 })).toEqual({ line: 1, column: 6 });
  });

  it("finds the line after any line break JavaScript counts", () => {
    expect(utf16Column('a\rb\r\nconst s = "😀", f', { line: 3, column: 14 })).toEqual({
      line: 3,
      column: 15,
    });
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

  // The allowance is parsed JSON, so a name is looked up as its own key, never on the prototype.
  it("treats a function named like an object property as any other", () => {
    expect(checkComplexity([offender("a.ts", "constructor", 20)], { "a.ts": {} })).toEqual([
      "a.ts:7 constructor: complexity 20, over the 15 limit. Simplify it; never add it to complexity-allowance.json.",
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

  // Same-named functions are told apart by order. Two that only swapped places hold the same
  // scores between them, so they pass; any other change is read by order, which sees a rise.
  it("passes same-named functions that swapped places, and fails one that rose as another fell", () => {
    const at = (name: string, line: number, score: number): Offender => ({
      file: "a.ts",
      name,
      line,
      score,
      base: "useEffect(…)",
    });
    const allowance = { "a.ts": { "useEffect(…)": 30, "useEffect(…) #2": 20 } };
    expect(
      checkComplexity([at("useEffect(…)", 1, 20), at("useEffect(…) #2", 9, 30)], allowance),
    ).toEqual([]);
    expect(
      lowerAllowance([at("useEffect(…)", 1, 20), at("useEffect(…) #2", 9, 30)], allowance),
    ).toEqual(allowance);
    const traded = checkComplexity(
      [at("useEffect(…)", 1, 16), at("useEffect(…) #2", 9, 25)],
      allowance,
    );
    expect(
      traded.some((line) => line.includes("#2: complexity 25, 20 allowed. It may only fall")),
    ).toBe(true);
  });

  // A key that only looks numbered is a name of its own, not one of `f`'s repeats.
  it("does not take a property named like a repeat for one", () => {
    const allowance = { "a.ts": { f: 20, "f #2": 16 } };
    const problems = checkComplexity(
      [
        { file: "a.ts", name: "f", line: 1, score: 16, base: "f" },
        { file: "a.ts", name: "f #2", line: 9, score: 20, base: "f #2" },
      ],
      allowance,
    );
    expect(problems.some((line) => line.includes("f #2: complexity 20, 16 allowed."))).toBe(true);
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

describe("lowerAllowance", () => {
  const offender = (file: string, name: string, score: number): Offender => ({
    file,
    name,
    line: 7,
    score,
  });

  it("writes each fall, drops what went, and keeps what may be renamed", () => {
    expect(
      lowerAllowance([offender("a.ts", "run", 20), offender("a.ts", "start", 25)], {
        "a.ts": { run: 30, stop: 18, begin: 25 },
        "b.ts": { gone: 40 },
      }),
    ).toEqual({ "a.ts": { run: 20, begin: 25 } });
  });

  // Two of a name that moved and changed: which entry is whose is unclear until the rise is fixed,
  // and lowering one by position could leave no order of the code that passes.
  it("lowers nothing of a name in a file while one of that name is over its entry", () => {
    const at = (name: string, line: number, score: number): Offender => ({
      file: "a.ts",
      name,
      line,
      score,
      base: "run",
    });
    const allowance = { "a.ts": { run: 20, "run #2": 18, "run #3": 16, other: 30 } };
    expect(
      lowerAllowance(
        [
          at("run", 1, 18),
          at("run #2", 5, 19),
          at("run #3", 9, 16),
          { ...at("other", 12, 25), base: "other" },
        ],
        allowance,
      ),
    ).toEqual({ "a.ts": { run: 20, "run #2": 18, "run #3": 16, other: 25 } });
  });

  // A new function of a listed name inserted above it takes the listed one's number; lowering by
  // position would hand the old function's entry to the new one and leave no way back.
  it("lowers nothing of a name in a file while one of that name is new beside listed ones", () => {
    const poll = (name: string, line: number, score: number): Offender => ({
      file: "a.ts",
      name,
      line,
      score,
      base: "poll",
    });
    const allowance = { "a.ts": { poll: 43 } };
    const inserted = [poll("poll", 74, 21), poll("poll #2", 120, 43)];
    expect(lowerAllowance(inserted, allowance)).toEqual(allowance);
    const problems = checkComplexity(inserted, allowance);
    // No number to lower to: that would hand the listed entry to the new function.
    expect(problems.some((line) => line.includes("Lower it"))).toBe(false);
    expect(problems.some((line) => line.includes("poll: complexity 21, 43 allowed. Another"))).toBe(
      true,
    );
    expect(
      problems.some(
        (line) =>
          line.includes("poll #2: complexity 43, over the 15 limit.") &&
          line.includes("the numbers shifted"),
      ),
    ).toBe(true);
  });

  // One entry, but a new one of its name inserted above takes that entry's place.
  it("tells a function that rose beside a new one of its name that the numbers may have shifted", () => {
    const poll = (name: string, line: number, score: number): Offender => ({
      file: "a.ts",
      name,
      line,
      score,
      base: "poll",
    });
    const problems = checkComplexity([poll("poll", 74, 55), poll("poll #2", 120, 43)], {
      "a.ts": { poll: 43 },
    });
    expect(
      problems.some(
        (line) => line.includes("poll: complexity 55, 43 allowed.") && line.includes("shifted"),
      ),
    ).toBe(true);
  });

  it("tells a function of a numbered name that rose that the numbers may have shifted", () => {
    const at = (name: string, line: number, score: number): Offender => ({
      file: "a.ts",
      name,
      line,
      score,
      base: "run",
    });
    const problems = checkComplexity([at("run", 1, 25)], { "a.ts": { run: 20, "run #2": 25 } });
    expect(
      problems.some(
        (line) => line.includes("It may only fall") && line.includes("the numbers shifted"),
      ),
    ).toBe(true);
    const single = checkComplexity([{ ...at("go", 1, 25), base: "go" }], { "a.ts": { go: 20 } });
    expect(single.some((line) => line.includes("shifted"))).toBe(false);
  });

  it("never adds an entry or raises one", () => {
    const lowered = lowerAllowance([offender("a.ts", "run", 40), offender("b.ts", "new", 30)], {
      "a.ts": { run: 30 },
    });
    expect(lowered).toEqual({ "a.ts": { run: 30 } });
    expect(checkComplexity([offender("a.ts", "run", 40)], lowered)).toHaveLength(1);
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
    expect(manifest.scripts.complexity).toBe("bun --no-env-file scripts/complexity.ts");
    const allowance = JSON.parse(readFileSync("complexity-allowance.json", "utf8"));
    for (const [path, names] of Object.entries<Record<string, number>>(allowance)) {
      expect(isMeasured(path), path).toBe(true);
      for (const [name, score] of Object.entries(names))
        expect(score, `${path} ${name}`).toBeGreaterThan(COMPLEXITY_LIMIT);
    }
  });

  // The whole script, Biome included, over a directory of its own, so a report it stops reading or
  // a function it stops finding fails here rather than passing everything.
  // The real script, Biome included, run in a bare repository, so a report it stops reading or a
  // file it stops finding fails here rather than passing everything.
  describe("run in a repository", () => {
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
      execFileSync("git", ["init", "-q"], { cwd: root });
      writeFileSync(join(root, "a.ts"), nested(6));
      // A test file over the limit is not measured.
      writeFileSync(join(root, "a.test.ts"), nested(8));
      writeFileSync(join(root, "complexity-allowance.json"), JSON.stringify(allowance));
      return root;
    };
    const script = join(process.cwd(), "scripts/complexity.ts");
    const run = (root: string, ...flags: string[]) =>
      spawnSync("bun", [script, ...flags], { cwd: root, encoding: "utf8" });
    const write = (root: string, path: string, text: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };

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
    });

    it("writes falls into the allowance with --lower, and still fails what only a person decides", () => {
      const root = setUp({ "a.ts": { tangled: 28, gone: 30 } });
      writeFileSync(join(root, "b.ts"), nested(6).replace("tangled", "fresh"));
      const lowered = run(root, "--lower");
      expect(lowered.status).toBe(1);
      expect(lowered.stderr).toContain("b.ts:1 fresh: complexity 21, over the 15 limit.");
      expect(lowered.stderr).not.toContain("a.ts");
      expect(JSON.parse(readFileSync(join(root, "complexity-allowance.json"), "utf8"))).toEqual({
        "a.ts": { tangled: 21 },
      });
    });

    // The pre-commit hook checks the next commit: what is staged, not what is on disk.
    it("reads the code and the allowance from git's index with --staged", () => {
      const root = setUp({});
      execFileSync("git", ["add", "a.ts", "complexity-allowance.json"], { cwd: root });
      // Simplified on disk only, and an untracked tangle beside it: neither is in the commit.
      writeFileSync(join(root, "a.ts"), nested(2));
      writeFileSync(join(root, "c.ts"), nested(7).replace("tangled", "loose"));
      const staged = run(root, "--staged");
      expect(staged.status).toBe(1);
      expect(staged.stderr).toContain("a.ts:1 tangled: complexity 21, over the 15 limit.");
      expect(staged.stderr).not.toContain("c.ts");

      writeFileSync(join(root, "complexity-allowance.json"), '{"a.ts":{"tangled":21}}');
      expect(run(root, "--staged").status).toBe(1);
      execFileSync("git", ["add", "complexity-allowance.json"], { cwd: root });
      expect(run(root, "--staged").status).toBe(0);
    });

    // The index holds a symlink as its target's path, which is not code; the working tree reads
    // the file it points to, which is measured under its own name.
    it("skips a staged symlink with --staged", () => {
      const root = setUp({ "a.ts": { tangled: 21 } });
      symlinkSync("./a.ts", join(root, "link.ts"));
      execFileSync("git", ["add", "."], { cwd: root });
      const staged = run(root, "--staged");
      expect(staged.stderr).toBe("");
      expect(staged.status).toBe(0);
    });

    // Biome skips a file over 1 MiB with a bare warning; the gate names it rather than pass it.
    it("names a file too large for Biome to score", () => {
      const root = setUp({ "a.ts": { tangled: 21 } });
      writeFileSync(join(root, "huge.ts"), "export const x = 1;\n".repeat(60_000));
      const result = run(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "complexity: too large for Biome to score (over 1 MiB), so split: huge.ts",
      );
      expect(result.stderr).not.toMatch(/^\s+at /m);
    });

    it("refuses a flag it does not know, and --staged with --lower", () => {
      const root = setUp({});
      expect(run(root, "--stage").status).toBe(2);
      expect(run(root, "--staged", "--lower").status).toBe(2);
    });

    // Every way the repo's own Biome configuration could keep a file from Biome, or raise the
    // limit for it; none reaches the folder the script lints in.
    it("scores a new tangle whatever Biome's configuration in the repo says", () => {
      const root = setUp({ "a.ts": { tangled: 21 } });
      const limit = { level: "info", options: { maxAllowedComplexity: 100 } };
      writeFileSync(
        join(root, "biome.json"),
        JSON.stringify({
          vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
          extends: ["./extra.json"],
          files: { includes: ["**", "!**/dist", "!skipped"] },
          linter: { includes: ["**", "!off"] },
          overrides: [
            {
              includes: ["raised/**"],
              linter: { rules: { complexity: { [RULE.split("/")[1] ?? ""]: limit } } },
            },
            { includes: ["js-off/**"], javascript: { linter: { enabled: false } } },
          ],
        }),
      );
      writeFileSync(join(root, "extra.json"), JSON.stringify({ linter: { enabled: false } }));
      const hidden = [
        "skipped/t.ts",
        "off/t.ts",
        "raised/t.ts",
        "js-off/t.ts",
        "nest/t.ts",
        "dist/t.ts",
        "lib/node_modules/x/t.ts",
      ];
      for (const path of hidden) write(root, path, nested(6));
      write(root, "nest/biome.json", '{"root":false,"extends":"//","linter":{"enabled":false}}');
      writeFileSync(join(root, ".gitignore"), "dist/\nnode_modules/\n");
      execFileSync("git", ["add", "-f", "dist/t.ts", "lib/node_modules/x/t.ts"], { cwd: root });
      // Bun loads .env into the script's environment. Biome would read its configuration from
      // the path BIOME_CONFIG_PATH names: one that raises the limit everywhere.
      write(
        root,
        "swap/biome.json",
        JSON.stringify({
          linter: { rules: { complexity: { [RULE.split("/")[1] ?? ""]: limit } } },
        }),
      );
      // NODE_OPTIONS would run code inside Biome's Node launcher; this one would only crash it.
      writeFileSync(
        join(root, ".env"),
        `BIOME_CONFIG_PATH=${join(root, "swap")}\nNODE_OPTIONS=--require=${join(root, "absent.cjs")}\n`,
      );

      const result = run(root);
      expect(result.status).toBe(1);
      for (const path of hidden)
        expect(result.stderr, path).toContain(
          `${path}:1 tangled: complexity 21, over the 15 limit.`,
        );
    });

    // Run as package.json runs it: a committed .env must not reach git. Pointing GIT_INDEX_FILE at
    // a missing index would empty git's tracked list and drop the force-added file with it.
    it("ignores a committed .env when run as package.json runs it", () => {
      const root = setUp({ "a.ts": { tangled: 21 } });
      writeFileSync(join(root, ".gitignore"), "dist/\n");
      write(root, "dist/t.ts", nested(6));
      execFileSync("git", ["add", "-f", "dist/t.ts"], { cwd: root });
      writeFileSync(join(root, ".env"), "GIT_INDEX_FILE=.absent-index\n");
      const manifest = JSON.parse(readFileSync("package.json", "utf8"));
      const [command = "", ...args] = String(manifest.scripts.complexity).split(" ");
      const result = spawnSync(
        command,
        args.map((arg) => (arg === "scripts/complexity.ts" ? script : arg)),
        { cwd: root, encoding: "utf8" },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("dist/t.ts:1 tangled: complexity 21, over the 15 limit.");
    });

    // Hidden from Biome, the tangle would read as gone; the suppression itself is what fails.
    it("fails a biome-ignore that hides a function from the rule", () => {
      const root = setUp({ "a.ts": { tangled: 21 } });
      writeFileSync(join(root, "a.ts"), `// biome-ignore lint/${RULE}: x\n${nested(6)}`);
      const hidden = run(root);
      expect(hidden.status).toBe(1);
      expect(hidden.stderr).toContain(`a.ts:1: a biome-ignore that covers ${RULE}.`);
    });

    // Biome reads U+2028, U+2029 and U+0085 as spaces and JavaScript as line breaks, so either
    // could hide a suppression from the scan or give a function another's name.
    it("fails a file holding a character Biome and JavaScript break lines on differently", () => {
      for (const separator of ["\u2028", "\u2029", "\u0085"]) {
        const root = setUp({ "a.ts": { tangled: 21 } });
        writeFileSync(join(root, "a.ts"), `/* biome-ignore${separator}lint: x */\n${nested(6)}`);
        const hidden = run(root);
        expect(hidden.status, JSON.stringify(separator)).toBe(1);
        expect(hidden.stderr).toContain("a.ts: holds U+2028, U+2029 or U+0085");
      }
    });
  });
});
