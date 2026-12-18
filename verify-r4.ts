/**
 * Checks the split is a move, declaration by declaration, token by token.
 *
 * bun verify.ts <base-sha>, from the repo root. Both sides are parsed with the TypeScript
 * compiler (5.x, beside this script). Each top-level declaration, and each class member, is
 * scanned into tokens: string and template literals stay whole, comments stay whole (whitespace
 * collapsed), whitespace is dropped, trailing commas are dropped, and a leading `export` is
 * ignored. Only the stated rewrites are then undone:
 *
 * compose.ts: the types moved to compose-deps.ts unchanged.
 *   R4 one hand edit to the file's doc: "`index.ts` is left as" reads "`bootNap` in `boot.ts` is".
 * computer-local-sandbox.ts
 *   R2 the bridge methods `#openBridge`, `#connectBridge`, `#closeBridge` became module functions:
 *      in base, `this.#x(` reads `x(`, and the method heading `#x(` reads `function x(`.
 *   R3 `static open`'s body became `openLocalDocker`'s, which answers with the constructor's
 *      argument: in head, `Result<ManagerOptions` reads `Result<LocalDockerSandboxManager`, and
 *      the success `value: { … }` reads `value: new LocalDockerSandboxManager({ … })`.
 *      Its parameter literal is compared with `OpenOptions`, and the constructor's with
 *      `ManagerOptions`.
 * Anything else that differs, and every declaration on one side only, is printed in full.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(`${import.meta.dir}/ts5/package.json`);
const loaded = require("typescript");
const ts: typeof import("typescript") = loaded.default ?? loaded;

const BASE = process.argv[2] ?? "";
let problems = 0;

function source(path: string, rev?: string): string {
  return rev === undefined
    ? readFileSync(path, "utf8")
    : execFileSync("git", ["show", `${rev}:${path}`], { encoding: "utf8" });
}

function scan(text: string): string[] {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const raw: string[] = [];
  const comment = (from: number) => {
    for (const range of ts.getLeadingCommentRanges(text, from) ?? [])
      raw.push(text.slice(range.pos, range.end).replace(/\s+/g, " "));
  };
  const walk = (node: import("typescript").Node) => {
    const children = node.getChildren(file).filter((child) => !ts.isJSDoc(child));
    if (children.length === 0) {
      comment(node.pos);
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.end > node.getStart(file))
        // The scanner gives a generic's closing brackets as `>>` in some positions and `> >` in
        // others; both are the same source, so they are compared as single `>`s.
        for (const t of /^>+$/.test(node.getText(file)) ? [...node.getText(file)] : [node.getText(file)])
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
    const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
    for (const statement of file.statements) {
      const full = statement.getFullText(file);
      if (ts.isImportDeclaration(statement)) {
        // Only a doc comment in front of an import is compared (a file header).
        const comments = scan(full).filter((t) => t.startsWith("/"));
        if (comments.length > 0) add(`comments before an import in ${path}`, comments, path);
        continue;
      }
      if (ts.isClassDeclaration(statement) && statement.name) {
        const cls = statement.name.text;
        for (const member of statement.members)
          add(
            `${cls}.${member.name?.getText(file) ?? "constructor"}`,
            scan(member.getFullText(file)),
            path,
          );
        add(
          cls,
          unexported(scan(text.slice(statement.getFullStart(), statement.members.pos))),
          path,
        );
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
  }
  return { decls, where };
}

/** The tokens of the bracketed group that opens at `start`. */
function group(tokens: string[], start: number): string[] {
  const open = tokens[start] as string;
  const close = { "{": "}", "(": ")" }[open] as string;
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    if (tokens[i] === open) depth += 1;
    else if (tokens[i] === close && --depth === 0) return tokens.slice(start, i + 1);
  }
  throw new Error("unbalanced");
}

/** A function's body: the first `{` after its parameter list at type depth 0. */
function body(tokens: string[]): string[] {
  const params = tokens.indexOf("(");
  let i = params + group(tokens, params).length;
  let angle = 0;
  for (; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === "<") angle += 1;
    else if (t === ">") angle -= 1;
    else if (t === ">>") angle -= 2;
    else if (t === "{" && angle === 0) return group(tokens, i);
    else if (t === "{") i += group(tokens, i).length - 1;
  }
  throw new Error("no body");
}

/** The first parameter's type literal. */
function paramLiteral(tokens: string[]): string[] {
  const params = tokens.indexOf("(");
  return group(tokens, tokens.indexOf("{", params));
}

function same(label: string, a: string[], b: string[]): boolean {
  if (a.join("\u0000") === b.join("\u0000")) return true;
  problems += 1;
  let s = 0;
  while (a[s] === b[s]) s += 1;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e])
    e += 1;
  console.log(`- DIFFERS: ${label}`);
  console.log(`    base: ${a.slice(s, a.length - e).join(" ")}`);
  console.log(`    head: ${b.slice(s, b.length - e).join(" ")}`);
  return false;
}

function report(
  title: string,
  base: Decls,
  head: { decls: Decls; where: Map<string, string> },
  pairs: Record<string, string>,
  stated: Map<string, string>,
): void {
  console.log(`\n## ${title}`);
  let identical = 0;
  const seen = new Set<string>();
  for (const [key, tokens] of base) {
    const headKey = pairs[key] ?? key;
    seen.add(headKey);
    const found = head.decls.get(headKey);
    if (stated.has(key)) {
      console.log(`- by a stated rewrite: ${key} -> ${stated.get(key)}`);
      continue;
    }
    if (found === undefined) {
      problems += 1;
      console.log(`- ONLY IN BASE: ${key}`);
      continue;
    }
    if (same(`${key} -> ${headKey} (${head.where.get(headKey)})`, tokens, found)) identical += 1;
  }
  for (const [key, tokens] of head.decls) {
    if (seen.has(key)) continue;
    console.log(`- new in head: ${key} (${head.where.get(key)})`);
    console.log(`    ${tokens.join(" ")}`);
  }
  console.log(
    `${identical} of ${base.size} base declarations identical; the rest are listed above.`,
  );
}

// ---------------------------------------------------------------- compose.ts

{
  const base = declarations(["apps/api/src/compose.ts"], BASE).decls;
  const head = declarations(["apps/api/src/compose.ts", "apps/api/src/compose-deps.ts"]);
  // R4, undone in head's doc.
  const doc = "comments before an import in apps/api/src/compose.ts";
  const R4_HEAD = "* `bootNap` in `boot.ts` is the thin thing";
  const R4_BASE = "* `index.ts` is left as the thin thing";
  const headDoc = head.decls.get(doc) as string[];
  if (!headDoc.some((t) => t.includes(R4_HEAD))) throw new Error("R4 not found in head");
  head.decls.set(doc, headDoc.map((t) => t.replace(R4_HEAD, R4_BASE)));
  report("compose.ts", base, head, {}, new Map());
}

// ---------------------------------------------------------------- computer-local-sandbox.ts

{
  const dir = "apps/api/scripts/";
  const files = [
    "computer-local-sandbox.ts",
    "computer-local-process.ts",
    "computer-local-open.ts",
    "computer-local-bridge.ts",
  ].map((f) => dir + f);
  const rawBase = declarations([`${dir}computer-local-sandbox.ts`], BASE).decls;
  const BRIDGE = ["openBridge", "connectBridge", "closeBridge"];
  // R2, applied to every base declaration.
  const r2 = (tokens: string[]) => {
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i] as string;
      if (
        t === "this" &&
        tokens[i + 1] === "." &&
        BRIDGE.includes((tokens[i + 2] ?? "").slice(1))
      ) {
        out.push((tokens[i + 2] as string).slice(1));
        i += 2;
      } else out.push(t);
    }
    return out;
  };
  const base: Decls = new Map([...rawBase].map(([k, v]) => [k, r2(v)]));
  for (const name of BRIDGE) {
    const key = `LocalDockerSandboxManager.#${name}`;
    const tokens = base.get(key) as string[];
    const at = tokens.indexOf(`#${name}`);
    base.set(key, [...tokens.slice(0, at), "function", name, ...tokens.slice(at + 1)]);
  }
  const head = declarations(files);
  const pairs = Object.fromEntries(BRIDGE.map((n) => [`LocalDockerSandboxManager.#${n}`, n]));
  const stated = new Map([
    ["LocalDockerSandboxManager.open", "openLocalDocker + a one-line open (R3)"],
    ["LocalDockerSandboxManager.constructor", "the same body, typed by ManagerOptions (R3)"],
  ]);
  report("computer-local-sandbox.ts", base, head, pairs, stated);

  // R3.
  const open = base.get("LocalDockerSandboxManager.open") as string[];
  const moved = (head.decls.get("openLocalDocker") as string[]).map((t, i, all) =>
    t === "ManagerOptions" && all[i - 1] === "<" && all[i - 2] === "Result"
      ? "LocalDockerSandboxManager"
      : t,
  );
  const ok = moved.findIndex(
    (t, i) => t === "ok" && moved[i + 2] === "true" && moved[i + 4] === "value" && moved[i + 6] === "{",
  );
  const literal0 = group(moved, ok + 6);
  moved.splice(ok + 6, literal0.length, "new", "LocalDockerSandboxManager", "(", ...literal0, ")");
  if (same("open's body -> openLocalDocker's body (R3)", body(open), body(moved)))
    console.log("- open's body: identical in openLocalDocker (R3).");
  const literal = (name: string) => {
    const t = head.decls.get(name) as string[];
    return group(t, t.indexOf("=") + 1);
  };
  if (same("open's parameter -> OpenOptions", paramLiteral(open), literal("OpenOptions")))
    console.log("- open's parameter type: identical to OpenOptions.");
  const ctor = base.get("LocalDockerSandboxManager.constructor") as string[];
  if (
    same("constructor's parameter -> ManagerOptions", paramLiteral(ctor), literal("ManagerOptions"))
  )
    console.log("- constructor's parameter type: identical to ManagerOptions.");
  const headCtor = head.decls.get("LocalDockerSandboxManager.constructor") as string[];
  if (same("constructor's body", body(ctor), body(headCtor)))
    console.log("- constructor's body: identical.");
  console.log(
    `    head open: ${(head.decls.get("LocalDockerSandboxManager.open") as string[]).join(" ")}`,
  );
  console.log(
    `    head constructor heading: ${headCtor.slice(0, headCtor.indexOf("{")).join(" ")}`,
  );
}

console.log(`\n${problems === 0 ? "OK" : "FAILED"}: ${problems} unexplained difference(s).`);
process.exit(problems === 0 ? 0 : 1);
