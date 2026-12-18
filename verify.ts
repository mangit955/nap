/**
 * Checks the split is a move, declaration by declaration, token by token.
 *
 * bun verify.ts <base-sha> from the repo root (it resolves `typescript` from there).
 * Both sides are parsed with the TypeScript compiler. Each top-level declaration, and each
 * member of class Turn, is scanned into tokens: string and template literals stay whole,
 * comments stay whole (whitespace collapsed), whitespace is dropped, and Biome's trailing commas
 * are dropped. Then only the stated rewrites are undone:
 *   - inside class Turn, `this.#x`, `this.x` and (in the moved functions) `turn.x` all become
 *     `SELF.x`, with `#turn` mapped to its new name `llm` (which members are public is tsc's to
 *     check, not this);
 *   - a call `f(this, …)` / `f(turn, …)` to a member that became a function becomes `SELF.f(…)`;
 *   - the moved functions' `export async function f(turn: Turn, …)` is compared as `async f(…)`;
 *   - `#name` in a Turn comment is compared as `name` (strings are never touched);
 *   - a leading `export` keyword is ignored.
 * Anything else that differs is printed in full.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(`${import.meta.dir}/ts5/package.json`);
const loaded = require("typescript"); const ts: typeof import("typescript") = loaded.default ?? loaded;

const BASE = process.argv[2] ?? "";
const SRC = "packages/agent/src/";
const FORWARD: Record<string, string> = { turn: "llm" };
const MOVED = new Set(["checkContext", "compact", "runTools", "runOne"]);

const fwd = (name: string) => FORWARD[name] ?? name;

function source(path: string, rev?: string): string {
  return rev === undefined
    ? readFileSync(path, "utf8")
    : execFileSync("git", ["show", `${rev}:${path}`], { encoding: "utf8" });
}

function scan(text: string, side: "base" | "head", moved: boolean, turnClass = true): string[] {
  // Private names are rewritten only in class Turn; NapAgentService keeps its own.
  const strip = turnClass;
  // Leaf tokens from the parser, so strings, templates and regexes come whole; comments from the
  // trivia before each leaf, and after the last one.
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const raw: string[] = [];
  const comment = (from: number) => {
    for (const range of ts.getLeadingCommentRanges(text, from) ?? []) {
      let tok = text.slice(range.pos, range.end).replace(/\s+/g, " ");
      if (strip) tok = tok.replace(/(?<![\w.])#(\w+)/g, (_, n: string) => fwd(n));
      raw.push(tok);
    }
  };
  const walk = (node: ts.Node) => {
    // JSDoc is trivia too: the comment ranges below already hold it.
    const children = node.getChildren(file).filter((child) => !ts.isJSDoc(child));
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.EndOfFileToken) return comment(node.pos);
      comment(node.pos);
      if (node.end > node.getStart(file)) raw.push(node.getText(file));
      return;
    }
    for (const child of children) walk(child);
  };
  walk(file);
  // Undo the stated rewrites.
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const t = raw[i] as string;
    const next = raw[i + 1];
    const after = raw[i + 2];
    // f(this, …) / f(turn, …) / f(this) / f(turn) for a moved member.
    if (
      MOVED.has(t) &&
      next === "(" &&
      (after === "this" || (moved && after === "turn")) &&
      raw[i - 1] !== "function" &&
      raw[i - 1] !== "."
    ) {
      out.push("SELF", ".", t, "(");
      i += raw[i + 3] === "," ? 3 : 2;
      continue;
    }
    if (t === "this" && next === ".") {
      const member = raw[i + 2] as string;
      out.push(
        "SELF",
        ".",
        strip && member.startsWith("#") ? fwd(member.slice(1)) : member,
      );
      i += 2;
      continue;
    }
    if (moved && side === "head" && t === "turn" && next === ".") {
      out.push("SELF", ".", raw[i + 2] as string);
      i += 2;
      continue;
    }
    out.push(strip && t.startsWith("#") ? fwd(t.slice(1)) : t);
  }
  return out.filter((t, i) => !(t === "," && [")", "]", "}", ">"].includes(out[i + 1] ?? "")));
}

function headerless(tokens: string[], moved: boolean, side: "base" | "head"): string[] {
  let t = tokens;
  // Leading comments stay; drop the first `export` after them.
  const first = t.findIndex((x) => !x.startsWith("//") && !x.startsWith("/*"));
  if (t[first] === "export") t = [...t.slice(0, first), ...t.slice(first + 1)];
  if (moved && side === "head") {
    const fn = t.indexOf("function");
    t = [...t.slice(0, fn), ...t.slice(fn + 1)];
    const open = t.indexOf("(");
    if (t[open + 1] === "turn" && t[open + 2] === ":" && t[open + 3] === "Turn")
      t = [...t.slice(0, open + 1), ...t.slice(open + (t[open + 4] === "," ? 5 : 4))];
  }
  return t;
}

function declarations(text: string, side: "base" | "head"): Map<string, string[]> {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const out = new Map<string, string[]>();
  const add = (key: string, node: ts.Node, moved: boolean, turnClass = true) => {
    if (out.has(key)) throw new Error(`duplicate ${key}`);
    out.set(key, headerless(scan(node.getFullText(), side, moved, turnClass), moved, side));
  };
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      // Only the comments before an import (a file's header doc) are compared, as one block.
      const comments = scan(statement.getFullText(), side, false).filter((t) => t.startsWith("/"));
      if (comments.length > 0) out.set(`header ${(comments[0] ?? "").slice(0, 50)}`, comments);
      if (ts.isImportDeclaration(statement)) continue;
    }
    if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      const cls = statement.name.text;
      for (const member of statement.members) {
        const raw = member.name?.getText() ?? "constructor";
        const name = cls === "Turn" && raw.startsWith("#") ? fwd(raw.slice(1)) : raw;
        // `run` and `#run` both exist: a private name that collides keeps its `#` as its key.
        const key = out.has(`${cls}.${name}`) ? `${cls}.${raw}` : `${cls}.${name}`;
        add(key, member, false, cls === "Turn");
      }
      // The class's own doc and heading, without its members.
      const head = text.slice(statement.getFullStart(), statement.members.pos);
      out.set(
        cls,
        scan(head, side, false).filter((t) => t !== "export"),
      );
      continue;
    }
    const named =
      (ts.isFunctionDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
      statement.name
        ? statement.name.text
        : ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.map((d) => d.name.getText()).join(",")
          : ts.isExportDeclaration(statement)
            ? `export {…} ${statement.getText()}`
            : `statement@${statement.pos}`;
    const moved = side === "head" && MOVED.has(named);
    add(moved ? `Turn.${named}` : named, statement, moved);
  }
  return out;
}

function compare(label: string, base: string[], head: string[]): void {
  const before = new Map<string, string[]>();
  const after = new Map<string, Map<string, string[]>>();
  for (const p of base)
    for (const [k, v] of declarations(source(p, BASE), "base")) before.set(k, v);
  const where = new Map<string, string>();
  for (const p of head)
    for (const [k, v] of declarations(source(p), "head")) {
      if (where.has(k)) throw new Error(`${k} in both ${where.get(k)} and ${p}`);
      where.set(k, p);
      after.set(k, new Map([[p, v]]));
    }
  console.log(`\n## ${label}`);
  let same = 0;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key);
    const entry = after.get(key);
    const b = entry ? [...entry.values()][0] : undefined;
    if (a === undefined || b === undefined) {
      console.log(`- only in ${a ? "base" : "head"}: ${key}${b ? ` (${where.get(key)})` : ""}`);
      if (b) console.log(`    ${b.join(" ")}`);
      continue;
    }
    if (a.join("\u0000") === b.join("\u0000")) {
      same += 1;
      continue;
    }
    console.log(`- differs: ${key} (${where.get(key)})`);
    let s = 0;
    while (a[s] === b[s]) s += 1;
    let e = 0;
    while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e])
      e += 1;
    console.log(`    base: ${a.slice(s, a.length - e).join(" ")}`);
    console.log(`    head: ${b.slice(s, b.length - e).join(" ")}`);
  }
  console.log(`${same} of ${before.size} base declarations identical after the stated rewrites.`);
}

compare(
  "agent-service.ts",
  [`${SRC}agent-service.ts`],
  ["agent-service.ts", "turn.ts", "turn-context.ts", "turn-tools.ts"].map((f) => SRC + f),
);
compare(
  "safety/commands.ts",
  [`${SRC}safety/commands.ts`],
  ["safety/commands.ts", "safety/shell-syntax.ts"].map((f) => SRC + f),
);
