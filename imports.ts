/**
 * Imports of the split: every name a head file imports must reach what base imported under that
 * name, or one of the split's own files (whose declarations verify.ts matches). No side-effect
 * import may appear or go.
 */
import { createRequire } from "node:module";

const require = createRequire(`${import.meta.dir}/ts5/package.json`);
const loaded = require("typescript");
const ts: typeof import("typescript") = loaded.default ?? loaded;

export function checkImports(
  baseFiles: string[],
  headFiles: string[],
  source: (path: string, rev?: string) => string,
  baseRev: string,
  headRev: string | undefined,
): number {
  let problems = 0;
  const bindings = (paths: string[], rev?: string) => {
    const out = new Map<string, Set<string>>();
    for (const path of paths) {
      const text = source(path, rev);
      const file = ts.createSourceFile(
        "x.tsx",
        text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const dir = path.slice(0, path.lastIndexOf("/"));
      for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement)) continue;
        let spec = (statement.moduleSpecifier as import("typescript").StringLiteral).text;
        if (spec.startsWith(".")) {
          const resolved: string[] = [];
          for (const part of `${dir}/${spec}`.split("/")) {
            if (part === "..") resolved.pop();
            else if (part !== ".") resolved.push(part);
          }
          spec = resolved.join("/");
        }
        const clause = statement.importClause;
        if (!clause) {
          problems += 1;
          console.log(`SIDE-EFFECT IMPORT ${spec} in ${path}`);
          continue;
        }
        const put = (local: string, imported: string) => {
          const set = out.get(local) ?? new Set<string>();
          set.add(`${spec}#${imported}`);
          out.set(local, set);
        };
        if (clause.name) put(clause.name.text, "default");
        const named = clause.namedBindings;
        if (named && ts.isNamespaceImport(named)) put(named.name.text, "*");
        else if (named)
          for (const element of named.elements)
            put(element.name.text, (element.propertyName ?? element.name).text);
      }
    }
    return out;
  };
  const base = bindings(baseFiles, baseRev);
  const head = bindings(headFiles, headRev);
  const own = new Set(headFiles);
  let checked = 0;
  for (const [local, targets] of head)
    for (const target of targets) {
      const spec = target.slice(0, target.indexOf("#"));
      if (own.has(spec)) {
        checked += 1;
        continue;
      }
      if (base.get(local)?.has(target)) checked += 1;
      else {
        problems += 1;
        console.log(
          `IMPORT ${local} from ${target}: base imported it as ${[...(base.get(local) ?? ["nothing"])].join(", ")}`,
        );
      }
    }
  for (const [local, targets] of base)
    if (targets.size > 1)
      console.log(`note: base imports ${local} from ${[...targets].join(" and ")}`);
  const unused = [...base.keys()].filter((local) => !head.has(local));
  if (unused.length > 0) {
    problems += unused.length;
    console.log(`BASE IMPORTS NO HEAD FILE IMPORTS: ${unused.join(", ")}`);
  }
  console.log(`${checked} head import bindings reach base's targets or the split's own files`);
  return problems;
}
