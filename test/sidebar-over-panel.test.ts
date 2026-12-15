/**
 * The sidebar's controls stay above the right panel wherever the panel floats as a sheet (below
 * 980px). `right-panel.css` layers the sheet and `globals.css` the sidebar, in one stacking
 * context, so the z-indexes in two files decide which one takes a tap. jsdom loads no stylesheet
 * and does no hit-testing, so this compares the numbers; a browser hit-test of every control is
 * the larger guard in issue #320.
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
const open = '.dashboard-frame[data-navigation-open="true"]';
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
    const drawer = zIndex(globals, PHONE, `${open} .dashboard-sidebar`);
    const drawerBackdrop = zIndex(globals, PHONE, ".sidebar-backdrop");
    expect(drawer).toBeGreaterThan(drawerBackdrop);
    const sheetUnderDrawer = zIndex(globals, PHONE, `${open} .t3-workbench`);
    expect(drawerBackdrop).toBeGreaterThan(sheetUnderDrawer);
    expect(sheetUnderDrawer).toBeGreaterThan(zIndex(globals, PHONE, `${open} .t3-panel-backdrop`));
    expect(zIndex(globals, PHONE, `${open} .mobile-sidebar-toggle`)).toBeGreaterThan(drawer);
  });

  it("keeps a phone's drawer under its own menus and the toasts", () => {
    // The sidebar's snooze and row menus are portalled to the body, so they share the drawer's
    // stacking context: a drawer raised past them opens each menu out of sight behind it.
    const layer = (path: string, pattern: RegExp) => {
      const match = readFileSync(join(web, "src", path), "utf8").match(pattern);
      if (!match?.[1]) throw new Error(`no layer in ${path}`);
      return Number(match[1]);
    };
    const menus = Math.min(
      layer("dashboard/snooze-menu.tsx", /nap-float fixed z-(\d+)/),
      layer("dashboard/session-context-menu.tsx", /nap-float fixed z-(\d+)/),
    );
    const toasts = layer("ui/toast.tsx", /fixed right-4 bottom-4 z-\[(\d+)\]/);
    expect(zIndex(globals, PHONE, `${open} .dashboard-sidebar`)).toBeLessThan(menus);
    expect(zIndex(globals, PHONE, `${open} .mobile-sidebar-toggle`)).toBeLessThanOrEqual(menus);
    expect(zIndex(globals, PHONE, ".sidebar-backdrop")).toBeLessThan(toasts);
  });

  it("starts a phone's sheet tab strip clear of the toggle", () => {
    expect(
      value(globals, PHONE, ".dashboard-frame .t3-workbench > .t3-panel-header", "padding-left"),
    ).toMatch(/48px.*var\(--t3-sheet-width\)/);
    expect(value(panel, SHEET, ".t3-workbench", "width")).toBe("var(--t3-sheet-width)");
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
