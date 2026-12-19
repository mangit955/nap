/**
 * What React Compiler makes of every function in the split, on base and on head.
 *
 * bun compiler.ts <repo-root> <base-sha> [head-sha]. Each file is compiled with the repo's own
 * babel-plugin-react-compiler, default options (Next's `reactCompiler: true`), with a logger.
 * For every component and hook it records whether the compiler compiled it or skipped it, and
 * why; and for every top-level function, the compiled code. A moved function must compile to the
 * same code on both sides. Prints the outcomes and the differences.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const root = process.argv[2] ?? ".";
const BASE = process.argv[3] ?? "";
const HEAD = process.argv[4];
const require = createRequire(`${root}/apps/web/package.json`);
const babel = require("@babel/core");
const compilerPath = require.resolve("babel-plugin-react-compiler");
const tsRequire = createRequire(`${import.meta.dir}/ts5/package.json`);
const tsLoaded = tsRequire("typescript");
const ts: typeof import("typescript") = tsLoaded.default ?? tsLoaded;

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

function source(path: string, rev?: string): string {
  return rev === undefined
    ? readFileSync(`${root}/${path}`, "utf8")
    : execFileSync("git", ["-C", root, "show", `${rev}:${path}`], { encoding: "utf8" });
}


/** The name of the top-level function or const whose span holds `line` (1-based). */
function enclosing(text: string, line: number | undefined): string {
  if (line === undefined) return "(anonymous)";
  const file = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  for (const statement of file.statements) {
    const start = file.getLineAndCharacterOfPosition(statement.getStart(file)).line + 1;
    const end = file.getLineAndCharacterOfPosition(statement.end).line + 1;
    if (line < start || line > end) continue;
    const named = statement as { name?: { getText(f: unknown): string } };
    const inner = ts.isVariableStatement(statement) ? statement.declarationList.declarations[0]?.name.getText(file) : named.name?.getText(file);
    return `${inner ?? "?"}${line === start ? "" : ` (a function inside it, at its line ${line - start + 1})`}`;
  }
  return "(anonymous)";
}

type Side = { outcomes: Map<string, string>; code: Map<string, string> };

function compile(paths: string[], rev?: string): Side {
  const outcomes = new Map<string, string>();
  const code = new Map<string, string>();
  for (const path of paths) {
    const text = source(path, rev);
    const events: string[] = [];
    const result = babel.transformSync(text, {
      filename: `${root}/${path}`,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          compilerPath,
          {
            logger: {
              logEvent(
                _file: string,
                event: { kind: string; fnName?: string | null; detail?: unknown; reason?: string },
              ) {
                const loc = (event as { fnLoc?: { start?: { line?: number } } }).fnLoc?.start?.line;
                const name = event.fnName ?? `${enclosing(text, loc)}`;
                if (event.kind === "CompileSuccess") outcomes.set(name, "compiled");
                else if (
                  event.kind === "CompileError" ||
                  event.kind === "CompileSkip" ||
                  event.kind === "PipelineError"
                ) {
                  const detail = event.detail as
                    | { reason?: string; options?: { reason?: string } }
                    | undefined;
                  const reason = detail?.options?.reason ?? detail?.reason ?? event.reason ?? "";
                  const previous = outcomes.get(name);
                  outcomes.set(
                    name,
                    `${previous?.startsWith("skipped") ? `${previous}; ` : "skipped: "}${String(reason).slice(0, 90)}`,
                  );
                }
                events.push(event.kind);
              },
            },
          },
        ],
      ],
    });
    const out: string = result.code;
    const file = ts.createSourceFile("x.tsx", out, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const fileCode = new Map<string, string>();
    for (const statement of file.statements) {
      let target: import("typescript").Node = statement;
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        const body = statement
          .getText(file)
          .replace(/^export\s+/, "")
          .replace(/\s+/g, " ");
        fileCode.set(statement.name.text, body);
      } else if (ts.isVariableStatement(statement)) {
        target = statement;
        const name = statement.declarationList.declarations
          .map((d) => d.name.getText(file))
          .join(",");
        fileCode.set(
          name,
          target
            .getText(file)
            .replace(/^export\s+/, "")
            .replace(/\s+/g, " "),
        );
      }
    }
    for (const [name, text] of inlineTemps(fileCode)) {
      if (code.has(name)) throw new Error(`${name} twice`);
      code.set(name, text);
    }
  }
  return { outcomes, code };
}

/** The compiler's hoisted `_tempN` helpers are numbered per file; compare them by their text. */
function inlineTemps(code: Map<string, string>): Map<string, string> {
  const temps = new Map([...code].filter(([name]) => /^_temp\d*$/.test(name)));
  const out = new Map<string, string>();
  for (const [name, text] of code) {
    if (temps.has(name)) continue;
    out.set(
      name,
      text.replace(/\b_temp\d*\b/g, (ref) => `<${(temps.get(ref) ?? ref).replace(/^function _temp\d*/, "function _temp")}>`),
    );
  }
  return out;
}

const base = compile(BASE_FILES, BASE);
const head = compile(HEAD_FILES, HEAD);
let problems = 0;
console.log("Compiler outcome per component and hook (base | head):");
for (const name of new Set([...base.outcomes.keys(), ...head.outcomes.keys()])) {
  const a = base.outcomes.get(name) ?? "(not seen)";
  const b = head.outcomes.get(name) ?? "(not seen)";
  const mark = a === b ? "same" : "DIFFERS";
  if (a !== b) problems += 1;
  console.log(`  ${mark.padEnd(7)} ${name}: ${a}${a === b ? "" : ` | ${b}`}`);
}
let same = 0;
for (const [name, compiled] of base.code) {
  const other = head.code.get(name);
  if (other === compiled) same += 1;
  else {
    console.log(`  compiled code differs: ${name}${other === undefined ? " (not in head)" : ""}`);
    if (process.env.SHOW && other) {
      let i = 0;
      while (compiled[i] === other[i]) i += 1;
      console.log(`    base: …${compiled.slice(Math.max(0, i - 80), i + 120)}`);
      console.log(`    head: …${other.slice(Math.max(0, i - 80), i + 120)}`);
    }
    if (name !== "SessionList") problems += 1;
  }
}
console.log(
  `${same} of ${base.code.size} base top-level functions and constants compile to identical code; ${problems} unexplained`,
);
process.exit(problems === 0 ? 0 : 1);
