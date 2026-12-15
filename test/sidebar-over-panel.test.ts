/**
 * The sidebar's controls stay above the right panel wherever the panel floats as a sheet.
 *
 * Below 980px `right-panel.css` lifts the right panel out of the grid into a fixed sheet with a
 * dimming backdrop, while `globals.css` positions the sidebar's toggles and the phone's drawer.
 * Both live in one stacking context, so which one takes a tap is decided by two z-indexes in two
 * files. When the sheet won, a phone's "Open sessions" button sat under the sheet's tab strip (a
 * tap closed the Browser tab instead), and the drawer it opened painted beneath the sheet while
 * the page behind it went inert, so the drawer took every tap while showing none of itself.
 *
 * jsdom loads no stylesheet and does no hit-testing, so no component test can see this. This reads
 * the two stylesheets and compares the numbers. The full proof, a browser hit-test of every control
 * at several widths, is the larger guard in issue #320.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const web = join(import.meta.dirname, "..", "apps/web");
const require = createRequire(join(web, "package.json"));
const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss") as {
  parse: (css: string) => Root;
};

type Declaration = { type: "decl"; prop: string; value: string };
type Rule = { type: "rule"; selectors: string[]; nodes: Node[]; parent?: Container };
type AtRule = { type: "atrule"; name: string; params: string; nodes?: Node[]; parent?: Container };
type Root = { type: "root"; nodes: Node[]; walkRules: (visit: (rule: Rule) => void) => void };
type Node = Declaration | Rule | AtRule | { type: "comment" };
type Container = Rule | AtRule | Root;

const sheet = (path: string) => postcss.parse(readFileSync(join(web, "src", path), "utf8"));
const globals = sheet("app/globals.css");
const panel = sheet("workspace/right-panel.css");

/** The media query a rule sits in, or "" at the top level. */
function media(rule: Rule): string {
  for (let parent = rule.parent; parent; parent = "parent" in parent ? parent.parent : undefined)
    if (parent.type === "atrule" && parent.name === "media") return parent.params;
  return "";
}

/** A property's value on the last rule for this exact selector inside this media query. */
function value(root: Root, query: string, selector: string, prop: string): string | undefined {
  let found: string | undefined;
  root.walkRules((rule) => {
    if (media(rule) !== query || !rule.selectors.includes(selector)) return;
    for (const node of rule.nodes)
      if (node.type === "decl" && node.prop === prop) found = node.value;
  });
  return found;
}

function zIndex(root: Root, query: string, selector: string): number {
  const raw = value(root, query, selector, "z-index");
  if (raw === undefined) throw new Error(`no z-index for ${selector} in @media ${query}`);
  return Number(raw);
}

const SHEET = "(max-width: 980px)";
const PHONE = "(max-width: 767px)";
const TABLET = "(width > 767px) and (max-width: 980px)";
const sheetZ = zIndex(panel, SHEET, ".t3-workbench");
const sheetBackdropZ = zIndex(panel, SHEET, ".t3-panel-backdrop");

describe("the sidebar over the right panel's sheet", () => {
  it("reads the sheet's layers from right-panel.css", () => {
    expect(sheetZ).toBeGreaterThan(sheetBackdropZ);
  });

  it("keeps a phone's sessions toggle above the sheet", () => {
    expect(zIndex(globals, PHONE, ".mobile-sidebar-toggle")).toBeGreaterThan(sheetZ);
  });

  it("opens a phone's drawer over the sheet, with its toggle above the drawer", () => {
    const open = '.dashboard-frame[data-navigation-open="true"]';
    const drawer = zIndex(globals, PHONE, `${open} .dashboard-sidebar`);
    expect(zIndex(globals, PHONE, ".sidebar-backdrop")).toBeGreaterThan(sheetZ);
    expect(drawer).toBeGreaterThan(zIndex(globals, PHONE, ".sidebar-backdrop"));
    expect(zIndex(globals, PHONE, `${open} .mobile-sidebar-toggle`)).toBeGreaterThan(drawer);
  });

  it("starts a phone's sheet tab strip clear of the toggle", () => {
    expect(
      value(globals, PHONE, ".dashboard-frame .t3-workbench > .t3-panel-header", "padding-left"),
    ).toMatch(/48px/);
  });

  it("keeps a tablet's sidebar toggle above the sheet's backdrop, and the sheet off the sidebar", () => {
    expect(zIndex(globals, TABLET, ".dashboard-frame .desktop-sidebar-toggle")).toBeGreaterThan(
      sheetZ,
    );
    expect(value(globals, TABLET, ".dashboard-frame .t3-workbench", "max-width")).toContain(
      "--sidebar-visible-width",
    );
  });
});
