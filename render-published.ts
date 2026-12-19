// Renders every report object in the published compare report.json through renderReport.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const repo = process.argv[2] ?? ".";
const head = join(repo, "packages/runtime/src/harbor-report-markdown.ts");
const mod = await import(existsSync(head) ? head : join(repo, "packages/runtime/src/harbor-report.ts"));
const json = JSON.parse(readFileSync(join(repo, "docs/napbench-terminal-bench-compare.report.json"), "utf8"));
const found: [string, unknown][] = [];
const walk = (v: unknown, path: string) => {
  if (v && typeof v === "object") {
    if ("rows" in v && "agreement" in v && "passRate" in v) found.push([path, v]);
    for (const [k, c] of Object.entries(v)) walk(c, `${path}.${k}`);
  }
};
walk(json, "$");
for (const [path, report] of found) {
  console.log(`===== ${path}`);
  console.log(mod.renderReport(report));
  const r = report as { agents: string[]; answerLeaks: unknown };
  console.log(mod.renderAnswerLeaks(r.agents.join(", "), r.answerLeaks).join("\n"));
}
console.error(`rendered ${found.length} reports`);
