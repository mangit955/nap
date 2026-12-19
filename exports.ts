/**
 * Public paths: each of the four original files must export, on head, exactly the names it
 * exported on base, whether declared there or re-exported from a split file.
 */
import { createRequire } from "node:module";

const require = createRequire(`${import.meta.dir}/ts5/package.json`);
const loaded = require("typescript");
const ts: typeof import("typescript") = loaded.default ?? loaded;

function exported(text: string): Set<string> {
  const file = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) for (const element of clause.elements) names.add(element.name.text);
      else names.add("*");
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (!modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(statement))
      for (const d of statement.declarationList.declarations) names.add(d.name.getText(file));
    else {
      const named = statement as { name?: { text: string } };
      if (named.name) names.add(named.name.text);
    }
  }
  return names;
}

/**
 * The one name a file stops exporting: `SteerStatus` from transcript.ts. Its only importer was
 * chat-transcript.tsx, whose code that used it moved to chat-transcript-items.tsx, which imports it
 * from transcript-items.ts; re-exported with no importer, the repo's unused-code gate (knip) fails.
 */
const DROPPED = new Set(["apps/web/src/chat/transcript.ts#SteerStatus"]);

export function checkExports(
  files: string[],
  source: (path: string, rev?: string) => string,
  baseRev: string,
  headRev: string | undefined,
): number {
  let problems = 0;
  for (const path of files) {
    const before = exported(source(path, baseRev));
    const after = exported(source(path, headRev));
    const gone = [...before].filter((name) => !after.has(name) && !DROPPED.has(`${path}#${name}`));
    for (const name of before)
      if (!after.has(name) && DROPPED.has(`${path}#${name}`)) console.log(`stated: ${path} no longer exports ${name}`);
    const added = [...after].filter((name) => !before.has(name));
    if (gone.length || added.length) {
      problems += 1;
      console.log(`EXPORTS of ${path} changed: gone ${gone.join(", ") || "none"}; added ${added.join(", ") || "none"}`);
    } else console.log(`exports of ${path}: the same as base, ${after.size} names`);
  }
  return problems;
}
