import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..");

/**
 * `@keyframes` names are global. Two stylesheets, or two places in one, that define the same name
 * do not merge: the later one wins for every element that uses the name, silently. That is how
 * the preview loader's two-blink face once played a one-second caret fade written for a landing
 * demo, with nothing failing anywhere.
 */
it("defines every @keyframes name once across the web app's stylesheets", () => {
  const seen = new Map<string, string[]>();
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".css"),
  );
  for (const file of files) {
    const css = readFileSync(join(SRC, file), "utf8");
    for (const match of css.matchAll(/@keyframes\s+([\w-]+)/g)) {
      const name = match[1] ?? "";
      seen.set(name, [...(seen.get(name) ?? []), file]);
    }
  }

  expect(files.length).toBeGreaterThan(1);
  const duplicates = [...seen].filter(([, where]) => where.length > 1);
  expect(Object.fromEntries(duplicates)).toEqual({});
});
