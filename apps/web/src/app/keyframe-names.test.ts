import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..");

function stylesheets(): Array<{ file: string; css: string }> {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".css"))
    .map((file) => ({ file, css: readFileSync(join(SRC, file), "utf8") }));
}

/**
 * `@keyframes` names are global. Two stylesheets, or two places in one, that define the same name
 * do not merge: the later one wins for every element that uses the name, silently. That is how
 * the preview loader's two-blink face once played a one-second caret fade written for a landing
 * demo, with nothing failing anywhere.
 */
it("defines every @keyframes name once across the web app's stylesheets", () => {
  const seen = new Map<string, string[]>();
  const files = stylesheets();
  for (const { file, css } of files) {
    for (const match of css.matchAll(/@keyframes\s+([\w-]+)/g)) {
      const name = match[1] ?? "";
      seen.set(name, [...(seen.get(name) ?? []), file]);
    }
  }

  expect(files.length).toBeGreaterThan(1);
  const duplicates = [...seen].filter(([, where]) => where.length > 1);
  expect(Object.fromEntries(duplicates)).toEqual({});
});

/**
 * A keyframe nothing animates with is dead code that reads as live: `ai-char`, `ai-char-fade` and
 * `ai-ring` outlived the morph card that played them, and a reader of `globals.css` had no way to
 * tell. Every name has to appear in some `animation` or `animation-name` declaration. The match
 * is by name across every stylesheet, which a CSS module's scoping does not change, since its own
 * rules name the keyframe as written. An inline `animation` style in a component is not read, so a
 * keyframe used only that way would be reported; none is, and a class is the house pattern.
 */
it("uses every @keyframes name in some animation declaration", () => {
  const files = stylesheets();
  // Comments are dropped first, so a commented-out `animation:` does not count as a use.
  const declarations = files.flatMap(({ css }) =>
    [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/animation(?:-name)?\s*:([^;}]*)/g)].map(
      (match) => match[1] ?? "",
    ),
  );
  const unused = files.flatMap(({ file, css }) =>
    [...css.matchAll(/@keyframes\s+([\w-]+)/g)]
      .map((match) => match[1] ?? "")
      .filter(
        (name) =>
          !declarations.some((value) => new RegExp(`(^|[\\s,])${name}($|[\\s,])`).test(value)),
      )
      .map((name) => `${file}: ${name}`),
  );

  expect(declarations.length).toBeGreaterThan(10);
  expect(unused).toEqual([]);
});
