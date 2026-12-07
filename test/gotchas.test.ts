import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GOTCHAS_DIR, parseGotchas, selectGotchas } from "../scripts/gotchas.ts";

const repoRoot = join(import.meta.dirname, "..");

const SAMPLE = `# Gotchas: Sample

Intro paragraph that is not a gotcha.

- **First rule.** Why it bites, with \`code\`.

- **Second rule about sockets.** More detail
  carried on a second line.

- **Third rule.** Mentions Sockets in its body.
`;

describe("parseGotchas", () => {
  it("returns each bullet's bold rule and its whole text, continuation lines included", () => {
    expect(parseGotchas(SAMPLE)).toEqual([
      { rule: "First rule.", text: "- **First rule.** Why it bites, with `code`." },
      {
        rule: "Second rule about sockets.",
        text: "- **Second rule about sockets.** More detail\n  carried on a second line.",
      },
      { rule: "Third rule.", text: "- **Third rule.** Mentions Sockets in its body." },
    ]);
  });

  it("gives a bullet with no bold rule an empty rule, so the repo check can find it", () => {
    expect(parseGotchas("- plain bullet\n")).toEqual([{ rule: "", text: "- plain bullet" }]);
  });
});

describe("selectGotchas", () => {
  const entries = parseGotchas(SAMPLE);

  it("picks by 1-based number", () => {
    expect(selectGotchas(entries, ["3"]).map((e) => e.rule)).toEqual(["Third rule."]);
  });

  it("picks every bullet whose text holds a word, ignoring case, in file order", () => {
    expect(selectGotchas(entries, ["SOCKETS"]).map((e) => e.rule)).toEqual([
      "Second rule about sockets.",
      "Third rule.",
    ]);
  });

  it("returns file order whatever order the queries came in", () => {
    expect(selectGotchas(entries, ["3", "1"]).map((e) => e.rule)).toEqual([
      "First rule.",
      "Third rule.",
    ]);
  });

  it("returns each bullet once when several queries pick it", () => {
    expect(selectGotchas(entries, ["2", "sockets"]).map((e) => e.rule)).toEqual([
      "Second rule about sockets.",
      "Third rule.",
    ]);
  });
});

describe("the gotchas files in this repo", () => {
  const files = readdirSync(join(repoRoot, GOTCHAS_DIR)).filter(
    (name) => name.endsWith(".md") && name !== "README.md",
  );

  it("are all read", () => {
    // Guards against the check going quiet because the folder moved.
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  it.each(files)(
    "%s: every bullet opens with a bold rule, which is what the index lists",
    (name) => {
      const markdown = readFileSync(join(repoRoot, GOTCHAS_DIR, name), "utf8");
      const entries = parseGotchas(markdown);
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.filter((entry) => entry.rule === "").map((entry) => entry.text)).toEqual([]);
    },
  );
});
