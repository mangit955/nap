// Fails when the repo carries code or dependencies nothing uses: an agent reads dead code as live
// and copies its patterns. knip finds them (its entry points are in knip.jsonc); this holds each
// kind's count to unused-code-allowance.json, which may only go down.
//
//   bun run unused-code
//
// A count above its allowance fails: something new is unused. A count below it fails too, until
// the allowance is lowered to match in the same change, so each cleanup locks in. A kind missing
// from the file is allowed zero. The one export and one type allowed today are in desktop image
// sources (packages/sandbox/src/desktop-protocol.ts, desktop-template.ts): any edit there needs a
// new DESKTOP_BUILD and a republished template, so they go with the next desktop change.
// CI's `check` job and check:changed both run this. Tested in test/unused-code.test.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

// One finding: a file, an export, a dependency. knip gives every kind as a list of these, except
// duplicate exports, where one finding is the list of names that export the same thing.
const Named = z.object({ name: z.string() });
const Finding = z.union([Named, z.array(Named)]);
const nameOf = (finding: z.infer<typeof Finding>) =>
  Array.isArray(finding) ? finding.map(({ name }) => name).join(" = ") : finding.name;
// knip's JSON reporter: one entry per file, each kind of finding a list under its own key.
const KnipReportSchema = z.object({
  issues: z.array(
    z.object({ file: z.string() }).catchall(z.union([z.array(Finding), z.unknown()])),
  ),
});
type KnipReport = z.infer<typeof KnipReportSchema>;

const AllowanceSchema = z.record(z.string(), z.int().nonnegative());
type Counts = Readonly<Record<string, number>>;

/** How many findings of each kind, and where each one is, for the message. */
export function countFindings(report: KnipReport): {
  counts: Counts;
  where: Readonly<Record<string, readonly string[]>>;
} {
  const counts: Record<string, number> = {};
  const where: Record<string, string[]> = {};
  for (const { file, ...kinds } of report.issues) {
    for (const [kind, value] of Object.entries(kinds)) {
      const findings = z.array(Finding).safeParse(value);
      if (!findings.success || findings.data.length === 0) continue;
      counts[kind] = (counts[kind] ?? 0) + findings.data.length;
      where[kind] = [...(where[kind] ?? []), `${file}: ${findings.data.map(nameOf).join(", ")}`];
    }
  }
  return { counts, where };
}

/** Each kind whose count differs from its allowance, as the line to print; empty when all agree. */
export function compareToAllowance(counts: Counts, allowance: Counts): string[] {
  const kinds = [...new Set([...Object.keys(counts), ...Object.keys(allowance)])].sort();
  return kinds.flatMap((kind) => {
    const found = counts[kind] ?? 0;
    const allowed = allowance[kind] ?? 0;
    if (found > allowed) return [`${kind}: ${found} unused, ${allowed} allowed. Delete them.`];
    if (found < allowed) {
      return [
        `${kind}: ${found} unused, ${allowed} allowed. Lower "${kind}" to ${found} in unused-code-allowance.json.`,
      ];
    }
    return [];
  });
}

function main(root: string): number {
  const knip = spawnSync(
    "bunx",
    ["knip", "--no-progress", "--no-config-hints", "--reporter", "json", "--no-exit-code"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (knip.status !== 0) {
    console.error(`unused-code: knip exited ${knip.status}\n${knip.stderr}`);
    return 2;
  }
  const { counts, where } = countFindings(KnipReportSchema.parse(JSON.parse(knip.stdout)));
  const allowance = AllowanceSchema.parse(
    JSON.parse(readFileSync(join(root, "unused-code-allowance.json"), "utf8")),
  );
  const problems = compareToAllowance(counts, allowance);
  if (problems.length === 0) {
    console.log("unused-code: every count matches unused-code-allowance.json.");
    return 0;
  }
  for (const problem of problems) {
    console.error(`unused-code: ${problem}`);
    const kind = problem.slice(0, problem.indexOf(":"));
    for (const line of where[kind] ?? []) console.error(`  ${line}`);
  }
  if (problems.some((problem) => problem.endsWith("Delete them."))) {
    console.error(
      "A finding knip gets wrong (an entry point it cannot see) belongs in knip.jsonc, with a comment saying why.",
    );
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
