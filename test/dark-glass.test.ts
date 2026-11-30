/**
 * The product's surfaces take their colours and their glass from tokens, in one place.
 *
 * The dashboard and the workspace declare their palette and one glass recipe (`--glass-filter`,
 * `--glass-tint`, with a rim token per kind of surface) in token blocks in `globals.css` and `right-panel.css`. Before
 * that, nine declarations each carried their own copy of `blur(16px) saturate(1.08)` and their own
 * fill, so a change to the glass meant finding all nine, and the recording viewer had already
 * drifted to a hard-coded `#0009` behind it. These checks read the source, since jsdom loads no
 * stylesheet and no component test can see either kind of drift.
 *
 * The landing page and the docs have palettes of their own and are not checked.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..");
const webSource = join(repoRoot, "apps/web/src");

/** The product's own sources: not the landing page, the docs, the sign-in page or test fixtures. */
function productFiles(directory: string, pattern: RegExp): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return directory === webSource && ["landing", "docs", "auth", "testing"].includes(entry.name)
        ? []
        : productFiles(path, pattern);
    return pattern.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const file = (path: string) => relative(repoRoot, path);

describe("dark glass", () => {
  it("blurs a product surface only with the shared recipe, or the 4px dim behind a dialog", () => {
    const strays = productFiles(webSource, /\.css$/).flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/backdrop-filter:\s*([^;{}]+);/g)]
        .map((match) => match[1]?.trim() ?? "")
        .filter((value) => !["var(--glass-filter)", "none", "blur(4px)"].includes(value))
        .map((value) => `${file(path)}: ${value}`),
    );
    expect(strays).toEqual([]);
  });

  it("declares the glass recipe at the root, so a dialog outside the dashboard still has glass", () => {
    // The settings page's API-key dialog opens with no `.dashboard-frame` above it. Declared only
    // in the dashboard's scopes, its fill, blur and edge all resolved to nothing there.
    const css = readFileSync(join(webSource, "app/globals.css"), "utf8");
    const roots = [...css.matchAll(/([^{}]+)\{[^}]*--glass-tint:/g)].map((match) =>
      (match[1] ?? "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split(",")
        .map((selector) => selector.trim()),
    );
    expect(roots.some((selectors) => selectors.includes(":root"))).toBe(true);
  });

  it("never puts a ringed shadow beside a rim, so a surface has one edge, as in T3 Code", () => {
    // `--shadow-card` and `--shadow-raised` end in a 1px ring. Beside a rim it sat 1px outside the
    // rim and doubled it into a 2px edge; a rimmed surface takes the `-drop` shadows instead.
    const doubled = productFiles(webSource, /\.css$/).flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/box-shadow:([^;{}]+);/g)]
        .map((match) => match[1] ?? "")
        .filter((value) => /-rim\)/.test(value) && /--shadow-(card|raised)\)/.test(value))
        .map((value) => `${file(path)}: ${value.trim()}`),
    );
    expect(doubled).toEqual([]);
  });

  it("names no colour by hex in a component (a .tsx or a CSS module)", () => {
    // What remains is not the palette. Logos are drawn in their owners' colours: Nap's mark, a
    // model vendor's mark, Google's on its sign-in button. A merged pull request's purple is the
    // one hue the sidebar shows, and a token for it would add a hue to a palette that has none.
    const logos = ["brand/nap-mark.tsx", "chat/model-picker/vendor-logo.tsx", "ui/icons.tsx"];
    const allowed = new Set(["dashboard/session-row.tsx: #a78bfa"]);
    const strays = productFiles(webSource, /\.(tsx|module\.css)$/).flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/(?<![\w&/])#[0-9a-fA-F]{3,8}\b(?![\w-])/g)]
        .map((match) => `${relative(webSource, path)}: ${match[0]}`)
        .filter((hit) => !allowed.has(hit) && !logos.some((logo) => hit.startsWith(`${logo}:`))),
    );
    expect(strays).toEqual([]);
  });

  it("closes a Base UI popup with its own fade, never by replaying the arrival", () => {
    // Base UI swaps `data-open` for `data-closed` as a popup leaves and keeps it mounted until its
    // animations end. `.nap-float` alone carries the arrival keyframes, so without a rule for
    // `data-closed` the model picker faded in a second time on its way out.
    const css = readFileSync(join(webSource, "app/globals.css"), "utf8");
    const closed = css.match(/\.nap-float\[data-closed\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(closed).toMatch(/animation:\s*none/);
    expect(closed).toMatch(/opacity:\s*0/);
    expect(closed).toMatch(/transition:[^;]*opacity/);
  });
});
