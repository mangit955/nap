// Reads `docs/gotchas/` as an index first, so an agent loads only the gotchas that touch its
// change. The files run to 65 KB each, about 16k tokens to read whole before every change in an
// area, while each bullet opens with a one-line bold rule and those rules are under a tenth of
// the text. Listing the rules, then printing the few bullets that apply, keeps every word in the
// files and drops what is read by about nine tenths.
//
//   bun run gotchas <area>                 # numbered rules, e.g. `bun run gotchas web`
//   bun run gotchas <area> <n|word>...     # those bullets in full: by number, or any whose
//                                          # text holds the word, ignoring case
//
// `test/gotchas.test.ts` keeps every bullet opening with a bold rule, so the index misses none.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const GOTCHAS_DIR = "docs/gotchas";

/** One bullet: its bold opening rule ("" when it has none) and its whole text. */
export type Gotcha = { rule: string; text: string };

/** The bullets of a gotchas file, in order. Lines before the first bullet are its preamble. */
export function parseGotchas(markdown: string): Gotcha[] {
  const entries: Gotcha[] = [];
  let lines: string[] | null = null;
  const flush = () => {
    if (lines === null) return;
    const text = lines.join("\n").trimEnd();
    const rule = /^- \*\*(.+?)\*\*/.exec(text)?.[1] ?? "";
    entries.push({ rule, text });
    lines = null;
  };
  for (const line of markdown.split("\n")) {
    if (line.startsWith("- ")) {
      flush();
      lines = [line];
    } else if (lines !== null && (line.startsWith("  ") || line.trim() === "")) {
      lines.push(line);
    } else {
      flush();
    }
  }
  flush();
  return entries;
}

/**
 * The bullets that any query picks, once each and in file order. A query of digits is a 1-based
 * bullet number; anything else matches a bullet whose text contains it, ignoring case.
 */
export function selectGotchas(entries: Gotcha[], queries: string[]): Gotcha[] {
  const picked = new Set<number>();
  for (const query of queries) {
    if (/^\d+$/.test(query)) {
      const index = Number(query) - 1;
      if (index >= 0 && index < entries.length) picked.add(index);
      continue;
    }
    const needle = query.toLowerCase();
    entries.forEach((entry, index) => {
      if (entry.text.toLowerCase().includes(needle)) picked.add(index);
    });
  }
  return [...picked].sort((a, b) => a - b).flatMap((index) => entries[index] ?? []);
}

function main(): void {
  const root = join(import.meta.dirname, "..");
  const dir = join(root, GOTCHAS_DIR);
  const areas = readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .map((name) => name.replace(/\.md$/, ""));
  const [area, ...queries] = process.argv.slice(2);
  if (area === undefined || !areas.includes(area)) {
    console.error(`usage: bun run gotchas <area> [<n|word>...]\nareas: ${areas.join(", ")}`);
    process.exit(2);
  }
  const entries = parseGotchas(readFileSync(join(dir, `${area}.md`), "utf8"));
  if (queries.length === 0) {
    entries.forEach((entry, index) => {
      console.log(`${index + 1}. ${entry.rule}`);
    });
    return;
  }
  const picked = selectGotchas(entries, queries);
  if (picked.length === 0) {
    console.error("no gotcha matched");
    process.exit(1);
  }
  console.log(picked.map((entry) => entry.text).join("\n\n"));
}

if (import.meta.main) main();
