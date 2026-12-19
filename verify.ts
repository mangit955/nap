/**
 * Token compare of the split. Usage (repo root): bun <this> <base-sha> [<head-dir>=.]
 *
 * For each split file, every top-level statement of the base file (imports aside) must appear
 * exactly once among the head files, with the same tokens: strings, templates and regexes are one
 * token each, comments are compared too. The only rewrite undone is an `export` keyword added to a
 * declaration. It also reports whether each statement's bytes are identical, and whether the head
 * files keep base's order. Anything else is printed as unexplained.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
// TypeScript 5's compiler API (the repo's TypeScript 7 has none), installed beside this script.
const ts: typeof import("typescript") = createRequire(join(import.meta.dir, "../ts5/package.json"))("typescript");

const [base, headDir = "."] = process.argv.slice(2);
if (!base) throw new Error("usage: verify.ts <base-sha> [<head-dir>]");

const GROUPS: Record<string, string[]> = {
  "packages/db/src/schema.ts": ["packages/db/src/schema.ts", "packages/db/src/schema-github.ts"],
  "packages/db/src/postgres-turn-queue.ts": [
    "packages/db/src/postgres-turn-queue.ts",
    "packages/db/src/turn-queue-violations.ts",
  ],
  "packages/runtime/src/harbor-report.ts": [
    "packages/runtime/src/harbor-report.ts",
    "packages/runtime/src/harbor-report-markdown.ts",
  ],
};

type Stmt = { key: string; tokens: string[]; comments: string[]; text: string; exported: boolean; file: string; index: number };

function statements(path: string, source: string): Stmt[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const out: Stmt[] = [];
  file.statements.forEach((stmt, index) => {
    if (ts.isImportDeclaration(stmt)) return;
    const names: string[] = [];
    if (ts.isVariableStatement(stmt))
      for (const d of stmt.declarationList.declarations) names.push(d.name.getText(file));
    else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) && stmt.name)
      names.push(stmt.name.text);
    else names.push(`<${ts.SyntaxKind[stmt.kind]}@${index}>`);
    const exported = !!ts.getModifiers?.(stmt as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    // The statement's own text, from its first token, with the `export` keyword removed.
    let own = stmt.getText(file);
    if (exported) own = own.replace(/^export\s+/, "");
    // Its tokens, with every template/regex rebuilt whole by the parser: walk the AST's leaves.
    const leaves: string[] = [];
    const visit = (node: ts.Node) => {
      if (node.kind === ts.SyntaxKind.ExportKeyword && node.parent === stmt) return;
      // Doc comments are compared below, as comments, so a new file's header can be told apart.
      if (ts.isJSDoc(node)) return;
      if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node) || ts.isStringLiteral(node) || ts.isTaggedTemplateExpression(node)) {
        // Whole, byte for byte: a changed SQL fragment, message or pattern is one changed token.
        if (ts.isTaggedTemplateExpression(node)) {
          leaves.push(node.tag.getText(file));
          leaves.push(`TEMPLATE:${node.template.getText(file)}`);
        } else leaves.push(`LIT:${node.getText(file)}`);
        return;
      }
      if (node.getChildCount(file) === 0) {
        leaves.push(node.getText(file));
        return;
      }
      for (const child of node.getChildren(file)) visit(child);
    };
    visit(stmt);
    // Comments: every comment inside the statement and the ones leading it.
    const full = stmt.getFullText(file);
    const comments = (full.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) ?? []);
    out.push({ key: names.join(","), tokens: leaves, comments, text: own, exported, file: path, index });
  });
  return out;
}

let unexplained = 0;
let identical = 0;
let byteIdentical = 0;
let total = 0;
for (const [basePath, headPaths] of Object.entries(GROUPS)) {
  const baseSource = execFileSync("git", ["show", `${base}:${basePath}`], { encoding: "utf8" });
  const before = statements(basePath, baseSource);
  const after = headPaths.flatMap((p) => statements(p, readFileSync(join(headDir, p), "utf8")));
  const byKey = new Map<string, Stmt[]>();
  for (const s of after) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
  console.log(`\n== ${basePath} -> ${headPaths.join(", ")}`);
  const seen = new Set<Stmt>();
  for (const b of before) {
    total += 1;
    const matches = byKey.get(b.key) ?? [];
    if (matches.length !== 1) {
      unexplained += 1;
      console.log(`  UNEXPLAINED ${b.key}: found ${matches.length} times in head`);
      continue;
    }
    const [h] = matches as [Stmt];
    seen.add(h);
    const sameTokens = JSON.stringify(b.tokens) === JSON.stringify(h.tokens);
    // Comments compared apart from where they lead: a new file's header leads its first statement.
    const extraComments = h.comments.filter((c) => !b.comments.includes(c));
    const lostComments = b.comments.filter((c) => !h.comments.includes(c));
    const sameBytes = b.text === h.text;
    const exportNote = b.exported === h.exported ? "" : h.exported ? " (+export)" : " (-export)";
    if (sameTokens && lostComments.length === 0) {
      identical += 1;
      if (sameBytes) byteIdentical += 1;
      if (extraComments.length > 0) console.log(`  ${b.key}: identical${exportNote}; new comment leading it in ${h.file}: ${JSON.stringify(extraComments.map((c) => c.slice(0, 70)))}`);
      else if (exportNote || !sameBytes || h.file !== basePath) console.log(`  ${b.key}: identical${exportNote}${sameBytes ? ", bytes identical" : ", tokens identical (reformatted)"} -> ${h.file}`);
    } else {
      unexplained += 1;
      console.log(`  UNEXPLAINED ${b.key}: tokens ${sameTokens ? "same" : "DIFFER"}, comments lost ${JSON.stringify(lostComments)}`);
      if (!sameTokens) {
        const i = b.tokens.findIndex((t, n) => t !== h.tokens[n]);
        console.log(`    first difference at token ${i}: base ${JSON.stringify(b.tokens.slice(i, i + 5))} head ${JSON.stringify(h.tokens.slice(i, i + 5))}`);
      }
    }
  }
  for (const h of after)
    if (!seen.has(h)) {
      unexplained += 1;
      console.log(`  UNEXPLAINED new statement in ${h.file}: ${h.key}`);
    }
  // Order: within each head file, the moved statements keep base's relative order.
  for (const p of headPaths) {
    const order = after.filter((s) => s.file === p).map((s) => before.findIndex((b) => b.key === s.key));
    const sorted = [...order].sort((x, y) => x - y);
    const kept = JSON.stringify(order) === JSON.stringify(sorted);
    if (!kept) unexplained += 1;
    console.log(`  order in ${p}: ${kept ? "base order kept" : `CHANGED ${JSON.stringify(order)}`}`);
  }
}

// Imports and the comments that lead them (a file's header doc is attached to its first import).
// Every binding keeps its local and imported name; its module may change only from a split file
// to the new file that now declares the name. Checked in the split files and in every other file
// the diff touches.
type Binding = { module: string; imported: string };
function bindings(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const map = new Map<string, Binding>();
  const comments: string[] = [];
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    comments.push(...(stmt.getFullText(file).match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) ?? []));
    const module = (stmt.moduleSpecifier as ts.StringLiteral).text;
    const clause = stmt.importClause;
    if (clause?.name) map.set(clause.name.text, { module, imported: "default" });
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) map.set(named.name.text, { module, imported: "*" });
    if (named && ts.isNamedImports(named))
      for (const el of named.elements)
        map.set(el.name.text, { module, imported: (el.propertyName ?? el.name).text });
  }
  return { map, comments };
}
// Which names each new file declares, and which base file it was split from.
const owner = new Map<string, string>();
const declares = new Map<string, Set<string>>();
for (const [basePath, headPaths] of Object.entries(GROUPS))
  for (const p of headPaths) {
    owner.set(p, basePath);
    declares.set(
      p,
      new Set(statements(p, readFileSync(join(headDir, p), "utf8")).flatMap((x) => x.key.split(","))),
    );
  }
const resolveSpec = (from: string, spec: string) =>
  spec.startsWith(".") ? join(from.split("/").slice(0, -1).join("/"), spec) : spec;
const changed = execFileSync("git", ["diff", "--name-only", "--diff-filter=M", base, "--", "*.ts", "*.tsx"], {
  encoding: "utf8",
})
  .split("\n")
  .filter((p) => p && !Object.values(GROUPS).flat().includes(p));
let importProblems = 0;
let bindingsChecked = 0;
function checkImports(beforePaths: string[], afterPaths: string[], label: string) {
  const before = new Map<string, Binding & { file: string }>();
  const beforeComments: string[] = [];
  for (const p of beforePaths) {
    let src = "";
    try {
      src = execFileSync("git", ["show", `${base}:${p}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      continue; // a file new in this change has no base imports
    }
    const b = bindings(p, src);
    for (const [k, v] of b.map) before.set(k, { ...v, file: p });
    beforeComments.push(...b.comments);
  }
  const afterComments: string[] = [];
  for (const p of afterPaths) {
    const a = bindings(p, readFileSync(join(headDir, p), "utf8"));
    afterComments.push(...a.comments);
    const self = owner.get(p);
    for (const [local, v] of a.map) {
      bindingsChecked += 1;
      const target = resolveSpec(p, v.module);
      const old = before.get(local);
      const unchanged =
        old !== undefined &&
        old.imported === v.imported &&
        resolveSpec(old.file, old.module) === resolveSpec(p, v.module);
      const moved =
        local === v.imported &&
        declares.get(target)?.has(v.imported) === true &&
        ((old !== undefined &&
          old.imported === v.imported &&
          resolveSpec(old.file, old.module) === owner.get(target)) ||
          (self !== undefined && owner.get(target) === self && old === undefined));
      if (!unchanged && !moved) {
        importProblems += 1;
        console.log(
          `  UNEXPLAINED import in ${p}: ${local} <- ${v.imported} from ${v.module} (base: ${old ? `${old.imported} from ${old.module}` : "none"})`,
        );
      }
    }
  }
  for (const c of beforeComments)
    if (!afterComments.includes(c)) {
      importProblems += 1;
      console.log(`  UNEXPLAINED comment before an import lost in ${label}: ${c.slice(0, 80)}`);
    }
  const added = afterComments.filter((c) => !beforeComments.includes(c));
  if (added.length > 0)
    console.log(
      `  new header comment in ${label}: ${added.map((c) => JSON.stringify(c.slice(0, 60))).join(", ")}`,
    );
}
// Every comment anywhere in a base file, trailing ones included, is still in one of its files.
console.log("\n== all comments");
for (const [basePath, headPaths] of Object.entries(GROUPS)) {
  const all = (src: string) => src.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) ?? [];
  const left = [...all(execFileSync("git", ["show", `${base}:${basePath}`], { encoding: "utf8" }))];
  const pool = headPaths.flatMap((p) => all(readFileSync(join(headDir, p), "utf8")));
  for (const c of pool) {
    const i = left.indexOf(c);
    if (i >= 0) left.splice(i, 1);
  }
  unexplained += left.length;
  console.log(`  ${basePath}: ${left.length === 0 ? "every comment kept" : `LOST ${JSON.stringify(left)}`}`);
}
console.log("\n== imports");
for (const [basePath, headPaths] of Object.entries(GROUPS)) checkImports([basePath], headPaths, basePath);
for (const p of changed) checkImports([p], [p], p);
console.log(
  `  ${bindingsChecked} import bindings in ${changed.length + Object.values(GROUPS).flat().length} files: ${importProblems} unexplained`,
);
unexplained += importProblems;
console.log(`\n${identical} of ${total} base statements identical (${byteIdentical} byte for byte), ${unexplained} unexplained`);
process.exit(unexplained === 0 ? 0 : 1);
