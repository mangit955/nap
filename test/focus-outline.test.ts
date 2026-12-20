/**
 * A focused control stays visible in forced colours (Windows High Contrast).
 *
 * The app draws focus as a ring, a wash or a border colour and hides the browser's outline;
 * forced colours removes all three. Per-element fixes went wrong three ways (issue #321): sign-in
 * fields with `outline-none`, which hides the outline in that mode too; an API key field whose
 * `outline-none` emptied the `--tw-outline-style` that its bare `focus-visible:outline` reads back,
 * so it drew no outline in any mode; and session-menu items with unprefixed `outline-hidden`, which
 * outlines every item there, focused or not. One rule in `globals.css` now outlines whatever has
 * keyboard focus in that mode. These checks keep that rule, keep anything from overriding it,
 * and catch the two shapes it cannot undo. jsdom renders no forced colours and computes no
 * outline, so they read the source.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoFiles } from "../scripts/source-files.ts";

const repoRoot = join(import.meta.dirname, "..");
const GLOBALS = "apps/web/src/app/globals.css";

/** The rule in `globals.css`, once its comments are stripped. */
const FOCUS_RULE =
  /@media \(forced-colors: active\) \{\s*:focus-visible \{\s*outline: 2px solid CanvasText !important;\s*outline-offset: -2px !important;\s*\}\s*\}/;

type Source = { path: string; contents: string };

const webSources: Source[] = repoFiles(repoRoot)
  .filter((path) => /^apps\/web\/src\/.*\.(tsx?|css)$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => ({ path, contents: readFileSync(join(repoRoot, path), "utf8") }));

/** Comments name the classes this file bans, to explain them; only code counts. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/**
 * Every class-like token inside a string literal: where class lists live. Quotes, braces and
 * the like split tokens too, so a class in `${on ? "…" : ""}` inside a template is its own token.
 */
function classTokens(contents: string): string[] {
  const literal = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  return [...withoutComments(contents).matchAll(literal)].flatMap((match) =>
    (match[1] ?? match[2] ?? match[3] ?? "").split(/[\s"'`{}()?,]+/),
  );
}

/** What is wrong with one class token, and what to use instead; none when it is fine. */
function tokenViolation(path: string, token: string): string[] {
  const variants = token.split(":");
  const utility = variants.pop() ?? "";
  if (token.includes("outline") && token.includes("!"))
    return [
      `${path}: \`${token}\` is an important utility, which outranks the forced-colours focus outline in ${GLOBALS}; drop the \`!\``,
    ];
  if (utility === "outline-hidden" && !variants.some((v) => v === "focus" || v === "focus-visible"))
    return [
      `${path}: \`${token}\` outlines the element in forced colours even when it is not focused; use \`outline-none\`, and ${GLOBALS} outlines it when focused`,
    ];
  if (utility === "outline")
    return [
      `${path}: bare \`${token}\` draws nothing beside \`outline-none\`, which empties the --tw-outline-style it reads; use \`${token}-solid\``,
    ];
  return [];
}

/** The class tokens and CSS that defeat the forced-colours outline, each with what to use. */
function focusOutlineViolations(sources: Source[]): string[] {
  return sources.flatMap(({ path, contents }) => {
    if (path.endsWith(".css")) {
      // The rule itself is the one allowed: its `!important` is what lets it win.
      const css = withoutComments(contents).replace(path === GLOBALS ? FOCUS_RULE : /$^/, "");
      const important = [...css.matchAll(/outline[\w-]*\s*:[^;{}]*!important/g)].map(
        ([text]) => `${path}: \`${text}\` outranks the forced-colours focus outline in ${GLOBALS}`,
      );
      const applied = [...css.matchAll(/@apply\s+([^;{}]+);/g)].flatMap(([, list = ""]) =>
        list.split(/\s+/).flatMap((token) => tokenViolation(path, token)),
      );
      return [...important, ...applied];
    }
    return classTokens(contents).flatMap((token) => tokenViolation(path, token));
  });
}

describe("forced-colours focus outline", () => {
  it("is declared once, at the top level of globals.css, for whatever has keyboard focus", () => {
    const css = withoutComments(readFileSync(join(repoRoot, GLOBALS), "utf8"));
    const at = css.search(FOCUS_RULE);
    expect(at).toBeGreaterThan(-1);
    // At the top level, so no `@supports`, `@container` or other block narrows where it applies.
    // (Its `!important` beats every normal declaration; an important one in a layer, such as a
    // Tailwind `!` utility, would still beat it, which is why the scan below bans those.) Count
    // the braces open where it starts.
    const before = css.slice(0, at);
    expect(before.split("{").length - before.split("}").length).toBe(0);
  });

  it("holds across the app's sources", () => {
    expect(webSources.length).toBeGreaterThan(100);
    expect(focusOutlineViolations(webSources)).toEqual([]);
  });

  it("names each shape that defeats it, and what to use instead", () => {
    const found = focusOutlineViolations([
      // #321's three: sign-in, the API key field (two literals, one element), session menu.
      { path: "a.tsx", contents: 'const FIELD = "border outline-hidden focus-visible:border-x";' },
      {
        path: "b.tsx",
        contents: 'const F = "outline-none " +\n  "focus-visible:outline focus-visible:outline-2";',
      },
      { path: "c.tsx", contents: '<Menu.Item className={cn("flex outline-hidden", x)} />' },
      { path: "d.tsx", contents: 'cn("!outline-none", "focus:outline-0!")' },
      { path: "e.css", contents: ".row:focus-visible { outline: none !important; }" },
      // Found in review: a class inside a template's `${…}`, an arbitrary property marked
      // important, a non-focus variant, and `@apply`.
      { path: "f.tsx", contents: `cn(\`px-2 \${on ? "focus-visible:outline" : ""}\`)` },
      { path: "g.tsx", contents: 'const A = "[outline:none]! md:outline-hidden";' },
      { path: "h.css", contents: ".x { @apply outline-hidden; }" },
    ]);
    expect(found).toEqual([
      expect.stringMatching(/^a\.tsx: `outline-hidden` outlines the element .*use `outline-none`/),
      expect.stringMatching(
        /^b\.tsx: bare `focus-visible:outline` .*use `focus-visible:outline-solid`/,
      ),
      expect.stringMatching(/^c\.tsx: `outline-hidden` outlines/),
      expect.stringMatching(/^d\.tsx: `!outline-none` is an important utility/),
      expect.stringMatching(/^d\.tsx: `focus:outline-0!` is an important utility/),
      expect.stringMatching(/^e\.css: `outline: none !important`/),
      expect.stringMatching(/^f\.tsx: bare `focus-visible:outline`/),
      expect.stringMatching(/^g\.tsx: `\[outline:none\]!` is an important utility/),
      expect.stringMatching(/^g\.tsx: `md:outline-hidden` outlines/),
      expect.stringMatching(/^h\.css: `outline-hidden` outlines/),
    ]);
  });

  it("passes the supported ways, and words in comments", () => {
    const found = focusOutlineViolations([
      {
        path: "ok.tsx",
        contents: [
          "// unprefixed `outline-hidden` and the bare `outline` are explained here",
          'const A = "outline-none focus-visible:ring-2";',
          'const B = "focus-visible:outline-hidden focus-visible:outline-solid outline-1";',
          'const url = "https://example.com/outline";',
        ].join("\n"),
      },
      { path: "ok.css", contents: ".a { outline: none; } /* outline: 0 !important */" },
    ]);
    expect(found).toEqual([]);
  });
});
