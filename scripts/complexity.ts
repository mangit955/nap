// Fails when a function grows more tangled than it is today. A function that nests branches and
// loops deep is one an agent edits against the path it traced and breaks the paths it did not.
// Biome's noExcessiveCognitiveComplexity scores each function (SonarSource's cognitive complexity:
// one point per branch or loop, more the deeper it sits); this holds every source function over
// COMPLEXITY_LIMIT to complexity-allowance.json, by file and name, and that list may only shrink.
//
//   bun run complexity
//
// A function over the limit that is not listed fails: simplify it. A listed function whose score
// rose fails too. One that fell, fell under the limit, or went fails until the allowance is lowered
// to match in the same change, so each simplification locks in. Entries are per function, not one
// total, so a new tangle fails even in the change that simplifies another. An entry is a name, not
// an identity: two functions of one file that share a name (two `useEffect(…)` callbacks) are told
// apart by order, so trading a score between them at exactly the same number goes unseen. Likewise
// a new function that replaces a listed one of the same name (`useCallback(…)` in the same
// component) inherits its entry, at no more than its score.
// The files scored are git's list, as file-size measures them, under a Biome configuration of this
// script's own, so nothing in the repo's Biome configuration can excuse one. A `biome-ignore`
// comment, which travels with the file, fails instead: the allowance is the one list of
// exceptions, and it can be read in one place.
// This stops a function being excused by configuration, a comment or a path. It does not stop code
// written to defeat it (a Bun preload or loader, an import that runs a file without a source
// extension as code, a patched launcher, an edit to this script), which is as plain in review as an
// edit to the allowance.
// CI's `check` job and check:changed both run this. Tested in test/complexity.test.ts.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ParserPlugin, parse } from "@babel/parser";
import { z } from "zod";
import { git } from "./check-changed.ts";
import { LINE_BREAK, measuredFiles } from "./source-files.ts";

/**
 * Biome's default, and SonarSource's. When the allowance was first written, 219 source functions
 * were over it, scoring 16 to 121 with a median of 24: a ceiling well above that would wave most
 * of them through as fine, and one at the default leaves each a number to bring down.
 */
export const COMPLEXITY_LIMIT = 15;

export const RULE = "complexity/noExcessiveCognitiveComplexity";

/** One function over the limit: where Biome put it, what this calls it, and its score. */
export type Offender = {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly score: number;
};
type Allowance = Readonly<Record<string, Readonly<Record<string, number>>>>;
type Position = { readonly line: number; readonly column: number };

// Biome's JSON reporter, the parts this reads. Biome calls the reporter experimental, so this is
// strict: a report in a shape it does not know would otherwise read as no offenders and pass.
const Point = z.object({ line: z.int().positive(), column: z.int().positive() });
const BiomeReportSchema = z.object({
  summary: z.object({ infos: z.int().nonnegative(), diagnosticsNotPrinted: z.literal(0) }),
  diagnostics: z.array(
    z.object({
      category: z.string(),
      message: z.string(),
      location: z.object({ path: z.string(), start: Point }),
    }),
  ),
});
const MESSAGE = /^Excessive complexity of (\d+) detected \(max: (\d+)\)\.$/;

/** Each diagnostic as a file, a position and a score; throws on anything it cannot read as one. */
export function readBiomeReport(json: string): { file: string; at: Position; score: number }[] {
  const report = BiomeReportSchema.parse(JSON.parse(json));
  if (report.diagnostics.length !== report.summary.infos)
    throw new Error("Biome's diagnostic count does not match the diagnostics it listed.");
  return report.diagnostics.map(({ category, message, location }) => {
    const match = MESSAGE.exec(message);
    if (category !== `lint/${RULE}` || !match)
      throw new Error(`unexpected diagnostic: ${category}: ${message}`);
    // A Biome release that changed its default would otherwise move the limit unnoticed.
    if (Number(match[2]) !== COMPLEXITY_LIMIT)
      throw new Error(`Biome measured against ${match[2]}, not ${COMPLEXITY_LIMIT}.`);
    // Biome's columns count code points from 1; `utf16Column` turns them into Babel's.
    const at = { line: location.start.line, column: location.start.column - 1 };
    return { file: location.path, at, score: Number(match[1]) };
  });
}

type Loc = { readonly start: Position; readonly end: Position };
/** A Babel node as this file reads it: its kind, its place, and its fields. */
type Node = { readonly type: string; readonly loc: Loc } & Readonly<Record<string, unknown>>;

const FUNCTION = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const CALL = new Set(["CallExpression", "OptionalCallExpression", "NewExpression"]);

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && "loc" in value;

const before = (a: Position, b: Position) =>
  a.line < b.line || (a.line === b.line && a.column <= b.column);

/** A key or binding's name: `run`, `#create`, `"/x"` as `/x`; otherwise none. */
function keyName(key: unknown): string | undefined {
  if (!isNode(key)) return undefined;
  if (key.type === "Identifier" || key.type === "JSXIdentifier") return String(key.name);
  if (key.type === "PrivateName") return `#${keyName(key.id)}`;
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") return String(key.value);
  return undefined;
}

/** The source text of a node, on one line, shortened to its last member when long. */
function textOf(node: unknown, source: string): string {
  if (!isNode(node)) return "?";
  const text = source.slice(Number(node.start), Number(node.end)).replace(/\s+/g, " ");
  const member = text.lastIndexOf(".");
  if (text.length <= 40) return text;
  return member < 0 ? `${text.slice(0, 40)}…` : `…${text.slice(member)}`;
}

/**
 * What a function is called, from itself or the place it sits: its own name, the variable,
 * property or JSX attribute it is assigned to, the call it is passed to (`useEffect(…)`, with a
 * first string argument kept, as in `app.get("/x")`), or `returned` and `iife` for a function
 * that is returned or called where it is written.
 */
function ownName(fn: Node, parent: Node | undefined, grand: Node | undefined, source: string) {
  const own = keyName(fn.id) ?? keyName(fn.key);
  if (own !== undefined || parent === undefined) return own ?? "anonymous";
  if (parent.type === "ReturnStatement" || parent.body === fn) return "returned";
  if (parent.callee === fn) return "iife";
  if (CALL.has(parent.type)) return callName(parent, source);
  return placeName(parent, grand, source) ?? "anonymous";
}

/** `callee(…)`, or `callee("first")` when the first argument is a string, as a route's path is. */
function callName(call: Node, source: string): string {
  const [first] = Array.isArray(call.arguments) ? call.arguments : [];
  const label = isNode(first) && first.type === "StringLiteral" ? JSON.stringify(first.value) : "…";
  return `${textOf(call.callee, source)}(${label})`;
}

/** The variable, property, assignment, export or JSX attribute a function is the value of. */
function placeName(parent: Node, grand: Node | undefined, source: string): string | undefined {
  if (parent.type === "VariableDeclarator") return keyName(parent.id);
  if (parent.type.endsWith("Property")) return keyName(parent.key);
  if (parent.type === "AssignmentExpression") return textOf(parent.left, source);
  if (parent.type === "ExportDefaultDeclaration") return "default";
  if (parent.type === "JSXExpressionContainer") return keyName(grand?.name);
  return undefined;
}

type Named = { readonly name: string; readonly loc: Loc };

/** Every function in a file, named by the functions and classes it sits in: `Outer > inner`. */
export function namedFunctions(source: string, path: string): Named[] {
  // JSX in .ts would read `<T>x` as an element; .tsx and every JavaScript kind may hold it.
  // Decorators and `accessor` fields are syntax Biome scores, so this must read them too.
  const plugins: ParserPlugin[] = [["decorators", {}], "decoratorAutoAccessors"];
  if (!/\.[cm]?ts$/i.test(path)) plugins.push("jsx");
  if (/\.[cm]?tsx?$/i.test(path)) plugins.push("typescript");
  const ast = parse(source, { sourceType: "module", plugins });
  const out: Named[] = [];
  const visit = (
    node: Node,
    parent: Node | undefined,
    grand: Node | undefined,
    chain: string[],
  ) => {
    let inner = chain;
    if (FUNCTION.has(node.type)) {
      inner = [...chain, ownName(node, parent, grand, source)];
      out.push({ name: inner.join(" > "), loc: node.loc });
    } else if (node.type.startsWith("Class") && keyName(node.id) !== undefined) {
      inner = [...chain, String(keyName(node.id))];
    }
    for (const child of Object.values(node).flat()) {
      if (isNode(child)) visit(child, node, parent, inner);
    }
  };
  if (isNode(ast.program)) visit(ast.program, undefined, undefined, []);
  return out;
}

/** The innermost function whose span holds the position Biome reported. */
export function nameAt(functions: readonly Named[], at: Position): string | undefined {
  let found: Named | undefined;
  for (const fn of functions) {
    if (!before(fn.loc.start, at) || !before(at, fn.loc.end)) continue;
    if (found === undefined || before(found.loc.start, fn.loc.start)) found = fn;
  }
  return found?.name;
}

const keyOf = (file: string, name: string) => `${file}\0${name}`;

/** Two functions of one file with one name are told apart by order: `run`, `run #2`. */
export function numberRepeats(offenders: readonly Offender[]): Offender[] {
  const seen = new Map<string, number>();
  return offenders.map((offender) => {
    const key = keyOf(offender.file, offender.name);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? offender : { ...offender, name: `${offender.name} #${count}` };
  });
}

const where = (file: string, name: string, line?: number) =>
  `${file}${line === undefined ? "" : `:${line}`} ${name}`;

type Entry = Omit<Offender, "line">;

const entries = (allowance: Allowance): Entry[] =>
  Object.entries(allowance).flatMap(([file, names]) =>
    Object.entries(names).map(([name, score]) => ({ file, name, score })),
  );

/**
 * A listed function that went, at the same score, from the file or under the name it now has, and
 * that no other new function has been matched to.
 */
function renamedFrom(offender: Offender, gone: readonly Entry[], claimed: ReadonlySet<Entry>) {
  return gone.find(
    (entry) =>
      !claimed.has(entry) &&
      entry.score === offender.score &&
      (entry.file === offender.file || entry.name === offender.name),
  );
}

function compareListed(offender: Offender, allowed: number): string[] {
  if (offender.score === allowed) return [];
  const prefix = `${where(offender.file, offender.name, offender.line)}: complexity ${offender.score}, ${allowed} allowed.`;
  return [
    offender.score > allowed
      ? `${prefix} It may only fall: move the new branching into a function of its own.`
      : `${prefix} Lower it to ${offender.score} in complexity-allowance.json.`,
  ];
}

/** The score the allowance records for a function, read as own keys: `constructor` is a name too. */
function allowedScore(allowance: Allowance, { file, name }: Offender): number | undefined {
  const scores = Object.hasOwn(allowance, file) ? allowance[file] : undefined;
  return scores !== undefined && Object.hasOwn(scores, name) ? scores[name] : undefined;
}

/**
 * What is wrong, one line per function, given every source function over the limit and the
 * allowance; empty when each is listed at its score and nothing listed has gone.
 */
export function checkComplexity(offenders: readonly Offender[], allowance: Allowance): string[] {
  const present = new Set(offenders.map(({ file, name }) => keyOf(file, name)));
  const gone = entries(allowance).filter(({ file, name }) => !present.has(keyOf(file, name)));
  const renamed = new Set<Entry>();
  const problems = offenders.flatMap((offender) => {
    const allowed = allowedScore(allowance, offender);
    if (allowed !== undefined) return compareListed(offender, allowed);
    const at = where(offender.file, offender.name, offender.line);
    const from = renamedFrom(offender, gone, renamed);
    if (from === undefined)
      return [
        `${at}: complexity ${offender.score}, over the ${COMPLEXITY_LIMIT} limit. Simplify it; never add it to complexity-allowance.json.`,
      ];
    renamed.add(from);
    return [
      `${at}: complexity ${offender.score}, the score of ${where(from.file, from.name)}, which went. If it is that function renamed or moved, rename its entry in complexity-allowance.json; if it is new, simplify it.`,
    ];
  });
  const removed = gone
    .filter((entry) => !renamed.has(entry))
    .map(
      ({ file, name }) =>
        `${where(file, name)}: no longer over ${COMPLEXITY_LIMIT}, or gone. Remove it from complexity-allowance.json.`,
    );
  return [...problems, ...removed].sort();
}

/** A code-point column, as Biome counts, as the UTF-16 column Babel counts, on that line. */
export function utf16Column(source: string, at: Position): Position {
  const line = source.split(LINE_BREAK)[at.line - 1] ?? "";
  return { line: at.line, column: [...line].slice(0, at.column).join("").length };
}

// `biome-ignore`, `-all` or `-start`, then the rules it names, up to the `:` that starts its reason.
const SUPPRESSION = /biome-ignore(?:-all|-start)?\s+([^:\n]*)/g;
// The rule, its group, or all of lint, each optionally with a `(value)` after it.
const COVERS_RULE = /^lint(?:\/complexity(?:\/noExcessiveCognitiveComplexity)?)?(?:\(.*\))?$/;

/**
 * The lines of a file that carry a Biome suppression covering the complexity rule. Read as text, so
 * a string that spells one out is flagged too; none does, and the message names the line.
 */
export function suppressions(source: string): number[] {
  if (!source.includes("biome-ignore")) return [];
  return source
    .split(LINE_BREAK)
    .flatMap((text, index) =>
      [...text.matchAll(SUPPRESSION)].some(([, rules]) =>
        (rules ?? "").split(/\s+/).some((rule) => COVERS_RULE.test(rule)),
      )
        ? [index + 1]
        : [],
    );
}

const AllowanceSchema = z.record(z.string(), z.record(z.string(), z.int().positive()));

// The whole of Biome's configuration for this run, in a folder holding nothing but the files
// measured. The repo's biome.json, any nested one, `extends`, `files.includes` and .gitignore can
// each keep a file from Biome, or raise the limit for it; none of them is in that folder, so the
// files git lists are the files scored, at Biome's default limit. Biome's rule itself leaves out
// getters, setters and `static {}` blocks: those are not scored, here or anywhere.
const BIOME_CONFIG = {
  vcs: { enabled: false },
  files: { includes: ["**"] },
  formatter: { enabled: false },
  assist: { enabled: false },
  linter: { enabled: true },
};

// The environment Biome starts with: enough for its Node launcher to find node and run. Not the
// script's own, which Bun fills from a committed .env: BIOME_CONFIG_PATH there would swap in
// another configuration, BIOME_BINARY another program, NODE_OPTIONS code of its own.
const ENVIRONMENT = ["PATH", "HOME", "TMPDIR", "SystemRoot"];

/**
 * Biome's report on the given files, scored in a folder of their own, with each diagnostic's path
 * put back. Each file is copied in under a flat name of its own (`7-routes.ts`), since Biome skips
 * some paths whatever its configuration says, `node_modules` among them.
 */
function lintAlone(root: string, files: readonly string[]): ReturnType<typeof readBiomeReport> {
  const alone = mkdtempSync(join(tmpdir(), "complexity-"));
  try {
    for (const [index, file] of files.entries())
      copyFileSync(join(root, file), join(alone, `${index}-${basename(file)}`));
    writeFileSync(join(alone, "biome.json"), JSON.stringify(BIOME_CONFIG));
    const env = Object.fromEntries(
      ENVIRONMENT.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]]],
      ),
    );
    const biome = spawnSync(
      join(import.meta.dirname, "../node_modules/.bin/biome"),
      [
        "lint",
        `--config-path=${alone}`,
        `--only=${RULE}`,
        "--reporter=json",
        "--max-diagnostics=none",
        ".",
      ],
      { cwd: alone, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    // Biome reports these as infos, so it exits 0 with offenders; anything else is a failed run.
    if (biome.status !== 0) throw new Error(`biome exited ${biome.status}\n${biome.stderr}`);
    return readBiomeReport(biome.stdout).map((found) => {
      const file = files[Number(/^(\d+)-/.exec(found.file)?.[1] ?? Number.NaN)];
      if (file === undefined)
        throw new Error(`Biome reported a file it was not given: ${found.file}`);
      return { ...found, file };
    });
  } finally {
    rmSync(alone, { recursive: true, force: true });
  }
}

/** Every function over the limit in the given files, named. */
function measure(root: string, files: readonly string[]): Offender[] {
  const parsed = new Map<string, { source: string; functions: Named[] }>();
  const load = (file: string) => {
    const source = readFileSync(join(root, file), "utf8");
    let functions: Named[];
    try {
      functions = namedFunctions(source, file);
    } catch (error) {
      // Biome scored it, so the syntax is valid: the parser here needs to learn it.
      throw new Error(`${file}: Biome scored it, but this script could not parse it to name it.`, {
        cause: error,
      });
    }
    const loaded = { source, functions };
    parsed.set(file, loaded);
    return loaded;
  };
  const named = lintAlone(root, files).map(({ file, at: biomeAt, score }) => {
    const { source, functions } = parsed.get(file) ?? load(file);
    const at = utf16Column(source, biomeAt);
    const name = nameAt(functions, at);
    if (name === undefined) throw new Error(`no function at ${file}:${at.line}:${at.column + 1}`);
    return { file, name, line: at.line, score };
  });
  return numberRepeats(named.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line));
}

// Characters Biome reads as spaces and JavaScript as line breaks. Where they disagree, a suppression
// can hide from the scan below and Biome's line can name another function, so a file may not hold
// one; none does, and a string that needs one can write it as an escape.
const SPLIT_BREAK = /[\u2028\u2029\u0085]/;

/**
 * One line per suppression in a measured file that would hide a function from the rule, and per
 * file whose lines Biome and JavaScript would count differently.
 */
function unreadable(root: string, files: readonly string[]): string[] {
  return files.flatMap((path) => {
    const source = readFileSync(join(root, path), "utf8");
    if (SPLIT_BREAK.test(source))
      return [
        `${path}: holds U+2028, U+2029 or U+0085, which Biome reads as a space and JavaScript as a line break. Write it as an escape, such as \\u2028.`,
      ];
    return suppressions(source).map(
      (line) =>
        `${path}:${line}: a biome-ignore that covers ${RULE}. Remove it and simplify the function instead: complexity-allowance.json is the one list of exceptions, and it only shrinks.`,
    );
  });
}

function main(root: string): number {
  const files = measuredFiles(root);
  const offenders = measure(root, files);
  const allowance = AllowanceSchema.parse(
    JSON.parse(readFileSync(join(root, "complexity-allowance.json"), "utf8")),
  );
  const problems = [...unreadable(root, files), ...checkComplexity(offenders, allowance)];
  if (problems.length === 0) {
    console.log(
      `complexity: every function over ${COMPLEXITY_LIMIT} is in complexity-allowance.json, at its score.`,
    );
    return 0;
  }
  for (const line of problems) console.error(`complexity: ${line}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The repository the command runs in, which is the one this script sits in except under test.
  const [root] = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (root === undefined) throw new Error("not inside a git repository");
  process.exitCode = main(root);
}
