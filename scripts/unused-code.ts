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
// knip's JSON reporter: one entry per file, each kind of finding a list under its own key. Strict
// on purpose: a kind in a shape this does not know would otherwise be counted as zero, and the
// gate would pass while checking nothing, so a knip upgrade that changes the report fails here.
const KnipReportSchema = z.object({
  issues: z.array(
    z
      .looseObject({ file: z.string() })
      .transform(({ file, ...kinds }) => ({ file, kinds }))
      .pipe(z.object({ file: z.string(), kinds: z.record(z.string(), z.array(Finding)) })),
  ),
});
type KnipReport = z.output<typeof KnipReportSchema>;

/** knip's JSON output, parsed; throws on a shape this script does not know. */
export function readKnipReport(stdout: string): KnipReport {
  return KnipReportSchema.parse(JSON.parse(stdout));
}

const AllowanceSchema = z.record(z.string(), z.int().nonnegative());
type Counts = Readonly<Record<string, number>>;

/** How many findings of each kind, and where each one is, for the message. */
export function countFindings(report: KnipReport): {
  counts: Counts;
  where: Readonly<Record<string, readonly string[]>>;
} {
  const counts: Record<string, number> = {};
  const where: Record<string, string[]> = {};
  for (const { file, kinds } of report.issues) {
    for (const [kind, findings] of Object.entries(kinds)) {
      if (findings.length === 0) continue;
      counts[kind] = (counts[kind] ?? 0) + findings.length;
      where[kind] = [...(where[kind] ?? []), `${file}: ${findings.map(nameOf).join(", ")}`];
    }
  }
  return { counts, where };
}

/** A kind whose count is not its allowance: above it, something new is unused; below it, the
 * allowance has to come down to match. */
export type Mismatch = { readonly kind: string; readonly found: number; readonly allowed: number };

/** Each kind whose count differs from its allowance; empty when all agree. A kind missing from
 * the allowance is allowed zero. */
export function compareToAllowance(counts: Counts, allowance: Counts): Mismatch[] {
  const kinds = [...new Set([...Object.keys(counts), ...Object.keys(allowance)])].sort();
  return kinds
    .map((kind) => ({ kind, found: counts[kind] ?? 0, allowed: allowance[kind] ?? 0 }))
    .filter(({ found, allowed }) => found !== allowed);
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
  const { counts, where } = countFindings(readKnipReport(knip.stdout));
  const allowance = AllowanceSchema.parse(
    JSON.parse(readFileSync(join(root, "unused-code-allowance.json"), "utf8")),
  );
  const mismatches = compareToAllowance(counts, allowance);
  if (mismatches.length === 0) {
    console.log("unused-code: every count matches unused-code-allowance.json.");
    return 0;
  }
  for (const { kind, found, allowed } of mismatches) {
    const prefix = `unused-code: ${kind}: ${found} unused, ${allowed} allowed.`;
    if (found > allowed) {
      console.error(`${prefix} Delete them.`);
      for (const line of where[kind] ?? []) console.error(`  ${line}`);
    } else {
      console.error(`${prefix} Lower "${kind}" to ${found} in unused-code-allowance.json.`);
    }
  }
  if (mismatches.some(({ found, allowed }) => found > allowed)) {
    console.error(
      "A finding knip gets wrong (an entry point it cannot see) belongs in knip.jsonc, with a comment saying why.",
    );
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(join(import.meta.dirname, ".."));
}
