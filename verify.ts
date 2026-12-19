/**
 * Checks the web split is a move, declaration by declaration, token by token.
 *
 * bun verify.ts <base-sha> [head-sha], from the repo root (head defaults to the working tree).
 * Both sides are parsed with the TypeScript 5 compiler (beside this script) as TSX. Every
 * top-level statement is scanned into tokens: string, template and JSX text tokens stay whole,
 * comments stay whole (whitespace collapsed), whitespace is dropped, trailing commas are dropped,
 * and a leading `export` is ignored. Imports are not compared, but a comment in front of one (a
 * file header) is. Only one rewrite is then undone:
 *
 * R1 session-list.tsx: the run of `SessionList`'s body from `const apply =` through the end of
 *    `const actions = { … };` (base lines 257-358) became `sessionActions`'s body, which returns
 *    `{ apply, rowsFor, actions }`; the line `const working = …;` inside it became a module-level
 *    `working`. In head, the call `const { apply, rowsFor, actions } = sessionActions({ … });`
 *    is put back as that run, and the run is checked against `sessionActions`'s body and
 *    `working` against the old line.
 *
 * Anything else that differs, and every declaration on one side only, is printed in full.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { checkExports } from "./exports.ts";
import { checkImports } from "./imports.ts";

const require = createRequire(`${import.meta.dir}/ts5/package.json`);
const loaded = require("typescript");
const ts: typeof import("typescript") = loaded.default ?? loaded;

const BASE = process.argv[2] ?? "";
const HEAD = process.argv[3];
let problems = 0;

const BASE_FILES = [
  "apps/web/src/chat/transcript.ts",
  "apps/web/src/chat/chat-transcript.tsx",
  "apps/web/src/workspace/thread-details.tsx",
  "apps/web/src/dashboard/session-list.tsx",
];
const HEAD_FILES = [
  ...BASE_FILES,
  "apps/web/src/chat/transcript-items.ts",
  "apps/web/src/chat/chat-transcript-items.tsx",
  "apps/web/src/workspace/thread-details-rows.tsx",
  "apps/web/src/workspace/thread-details-git.ts",
  "apps/web/src/dashboard/session-list-parts.tsx",
  "apps/web/src/dashboard/session-list-actions.ts",
];
/** What head may hold that base does not: the new files' headers and the re-exports. */
const EXPECTED_HEAD_ONLY = [
  "comments before an import in apps/web/src/chat/transcript-items.ts",
  "comments before an import in apps/web/src/chat/chat-transcript-items.tsx",
  "comments before an import in apps/web/src/workspace/thread-details-rows.tsx",
  "comments before an import in apps/web/src/dashboard/session-list-parts.tsx",
  "comments before an import in apps/web/src/workspace/thread-details-git.ts",
  // Their siblings are client modules, as each file was before the split.
  "directive in apps/web/src/chat/chat-transcript-items.tsx",
  "directive in apps/web/src/workspace/thread-details-rows.tsx",
  "directive in apps/web/src/dashboard/session-list-parts.tsx",
  "re-export in apps/web/src/chat/transcript.ts",
  "re-export in apps/web/src/chat/chat-transcript.tsx",
];

/**
 * The review round reworded two moved comments, now stale where they sit. On head each is put
 * back to base's words before comparing, and nothing else in the file may differ:
 * R2 SessionList's doc names `sessionActions` as where the actions end;
 * R3 Speaker's doc says it is told apart "in the fold (`transcript.ts`)" rather than "here".
 */
const REWORDED: [path: string, head: string, base: string][] = [
  [
    "apps/web/src/dashboard/session-list.tsx",
    " * bulk bar — ends in the same few functions (`sessionActions`, in `session-list-actions.ts`), and\n * those hand the server one list of `NavigationStep`s through `onApply`. The navigation hook draws\n * those steps at once and puts them back if the server refuses, so nothing in either file waits on\n * a request.",
    " * bulk bar — ends in the same few functions here, and those hand the server one list of\n * `NavigationStep`s through `onApply`. The navigation hook draws those steps at once and puts\n * them back if the server refuses, so nothing in this file waits on a request.",
  ],
  [
    "apps/web/src/chat/transcript-items.ts",
    "apart in the fold (`transcript.ts`) rather than in the component",
    "apart here rather than in the component",
  ],
];

function source(path: string, rev?: string): string {
  let text =
    rev === undefined
      ? readFileSync(path, "utf8")
      : execFileSync("git", ["show", `${rev}:${path}`], { encoding: "utf8" });
  if (rev !== BASE)
    for (const [file, head, base] of REWORDED)
      if (file === path) {
        if (text.split(head).length !== 2) throw new Error(`R2/R3: ${file} lacks its rewording`);
        text = text.replace(head, base);
      }
  return text;
}

function scan(text: string): string[] {
  const file = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const raw: string[] = [];
  const comment = (from: number) => {
    for (const range of ts.getLeadingCommentRanges(text, from) ?? [])
      // A doc comment is compared by its words: the `*` that opens each line goes, so a rewrap of
      // the same words is the same comment.
      raw.push(text.slice(range.pos, range.end).replace(/\n\s*\*(?!\/)/g, " ").replace(/\s+/g, " "));
  };
  const walk = (node: import("typescript").Node) => {
    const children = node.getChildren(file).filter((child) => !ts.isJSDoc(child));
    if (children.length === 0) {
      comment(node.pos);
      if (node.kind === ts.SyntaxKind.JsxText) {
        // JSX text is compared with its whitespace collapsed, which is how React reads it.
        const t = node.getText(file).replace(/\s+/g, " ").trim();
        if (t !== "") raw.push(`jsx:${t}`);
        return;
      }
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.end > node.getStart(file))
        for (const t of /^>+$/.test(node.getText(file))
          ? [...node.getText(file)]
          : [node.getText(file)])
          raw.push(t);
      return;
    }
    for (const child of children) walk(child);
  };
  walk(file);
  return raw.filter((t, i) => !(t === "," && [")", "]", "}", ">"].includes(raw[i + 1] ?? "")));
}

function unexported(tokens: string[]): string[] {
  const first = tokens.findIndex((x) => !x.startsWith("//") && !x.startsWith("/*"));
  return tokens[first] === "export"
    ? [...tokens.slice(0, first), ...tokens.slice(first + 1)]
    : tokens;
}

type Decls = Map<string, string[]>;

function declarations(paths: string[], rev?: string): { decls: Decls; where: Map<string, string> } {
  const decls: Decls = new Map();
  const where = new Map<string, string>();
  const add = (key: string, tokens: string[], path: string) => {
    if (decls.has(key)) throw new Error(`${key} twice (${where.get(key)}, ${path})`);
    decls.set(key, tokens);
    where.set(key, path);
  };
  for (const path of paths) {
    const text = source(path, rev);
    const file = ts.createSourceFile(
      "x.tsx",
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    // A directive (`"use client"`) is compared per file, since it means something per file.
    let reexports: string[] = [];
    for (const statement of file.statements) {
      const full = statement.getFullText(file);
      if (ts.isImportDeclaration(statement)) {
        const comments = scan(full).filter((t) => t.startsWith("/"));
        if (comments.length > 0) add(`comments before an import in ${path}`, comments, path);
        continue;
      }
      if (ts.isExportDeclaration(statement)) {
        reexports = [...reexports, ...scan(full)];
        continue;
      }
      if (
        ts.isExpressionStatement(statement) &&
        ts.isStringLiteral(statement.expression) &&
        statement === file.statements[0]
      ) {
        add(`directive in ${path}`, scan(full), path);
        continue;
      }
      const name =
        (ts.isFunctionDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
        statement.name
          ? statement.name.text
          : ts.isVariableStatement(statement)
            ? statement.declarationList.declarations.map((d) => d.name.getText(file)).join(",")
            : `statement: ${statement.getText(file).slice(0, 60)}`;
      add(name, unexported(scan(full)), path);
    }
    if (reexports.length > 0) add(`re-export in ${path}`, reexports, path);
  }
  return { decls, where };
}

function indexOfRun(haystack: string[], needle: string[]): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

function report(what: string, a: string[], b: string[]) {
  problems += 1;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  console.log(`DIFFERS ${what} at token ${i}`);
  console.log(`  base: ${a.slice(Math.max(0, i - 8), i + 12).join(" ")}`);
  console.log(`  head: ${b.slice(Math.max(0, i - 8), i + 12).join(" ")}`);
}

const base = declarations(BASE_FILES, BASE);
const head = declarations(HEAD_FILES, HEAD);

// R1.
const baseList = source("apps/web/src/dashboard/session-list.tsx", BASE).split("\n");
const run = scan(baseList.slice(256, 358).join("\n"));
const workingLine = scan(baseList[260] ?? "");
const runWithoutWorking = scan(
  [...baseList.slice(256, 260), ...baseList.slice(261, 358)].join("\n"),
);
const call = scan(
  "const { apply, rowsFor, actions } = sessionActions({ onApply, byId, now, onDelete });",
);
const headList = head.decls.get("SessionList") ?? [];
const at = indexOfRun(headList, call);
const baseListTokens = base.decls.get("SessionList") ?? [];
if (at < 0 || indexOfRun(baseListTokens, run) < 0) {
  problems += 1;
  console.log("R1: call or run not found");
} else {
  const restored = [...headList.slice(0, at), ...run, ...headList.slice(at + call.length)];
  if (same(restored, baseListTokens))
    console.log("R1 SessionList: identical once the run is put back");
  else report("SessionList (R1)", baseListTokens, restored);
  head.decls.set("SessionList", baseListTokens);
}
const actions = head.decls.get("sessionActions") ?? [];
const bodyStart = actions.indexOf("{", actions.indexOf(")"));
// sessionActions's body, between its parameter type's closing `) {` and `return`.
const open = indexOfRun(actions, [")", "{"]);
const ret = indexOfRun(actions, ["return", "{", "apply", ",", "rowsFor", ",", "actions", "}", ";"]);
const inner = actions.slice(open + 2, ret);
if (bodyStart < 0 || ret < 0 || !same(inner, runWithoutWorking)) {
  report("sessionActions body (R1)", runWithoutWorking, inner);
} else console.log("R1 sessionActions: body is base lines 257-358 less `working`, token for token");
head.decls.delete("sessionActions");
const workingHead = head.decls.get("working") ?? [];
// The lifted line keeps its tokens; head adds a doc comment above it.
const workingCode = workingHead.filter((t) => !t.startsWith("/*"));
if (same(workingCode, workingLine)) console.log("R1 working: the base line, token for token");
else report("working (R1)", workingLine, workingCode);
head.decls.delete("working");

let identical = 0;
for (const [key, tokens] of base.decls) {
  const other = head.decls.get(key);
  if (other === undefined) {
    problems += 1;
    console.log(`ONLY IN BASE ${key} (${base.where.get(key)})`);
    continue;
  }
  if (same(tokens, other)) identical += 1;
  else report(`${key} (${base.where.get(key)} -> ${head.where.get(key)})`, tokens, other);
}
const expected = new Set(EXPECTED_HEAD_ONLY);
for (const key of head.decls.keys()) {
  if (base.decls.has(key)) continue;
  if (expected.has(key)) {
    console.log(`expected, head only: ${key}`);
    continue;
  }
  if (key.startsWith("directive in ")) {
    console.log(`expected, head only: ${key} (${(head.decls.get(key) ?? []).join(" ")})`);
    continue;
  }
  problems += 1;
  console.log(
    `ONLY IN HEAD ${key} (${head.where.get(key)}): ${(head.decls.get(key) ?? []).join(" ").slice(0, 200)}`,
  );
}
for (const key of EXPECTED_HEAD_ONLY)
  if (!head.decls.has(key)) {
    problems += 1;
    console.log(`MISSING IN HEAD ${key}`);
  }
problems += checkExports(BASE_FILES, source, BASE, HEAD);
problems += checkImports(BASE_FILES, HEAD_FILES, source, BASE, HEAD);
console.log(
  `${identical} of ${base.decls.size} base declarations identical; ${problems} unexplained differences`,
);
process.exit(problems === 0 ? 0 : 1);
