import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GLANCE_MS, HERO_SETTLED_MS } from "./landing-nav.tsx";

/**
 * The landing page draws its focus ring in `currentColor`, which is right for text links and
 * wrong for a button whose text is dark on a light fill: the ring sits outside the fill, on the
 * dark page, in the dark text colour, and cannot be seen. So each light-filled control carries
 * its own ring colour, and that rule has to *win* against the page-wide one. A first fix wrote
 * the colour on a selector the page-wide rule outranked, and a check that only looked for the
 * declaration passed it.
 *
 * Read from source because jsdom computes no outline colours; `scripts/check-landing.js` checks
 * the rendered contrast in a real browser.
 */
const css = readFileSync(join(import.meta.dirname, "./landing.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selector = "", body = ""], at) => ({
    selector: selector.trim(),
    body,
    at,
  }),
);

/** Specificity as [ids, classes, elements], enough for this stylesheet's selectors. `:is()`
 *  counts as its most specific argument, per the spec. */
function specificity(selector: string): [number, number, number] {
  let rest = selector;
  let extra: [number, number, number] = [0, 0, 0];
  for (const [whole, inner = ""] of selector.matchAll(/:is\(([^)]*)\)/g)) {
    const best = inner
      .split(",")
      .map((part) => specificity(part.trim()))
      .sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0];
    if (best) extra = [extra[0] + best[0], extra[1] + best[1], extra[2] + best[2]];
    rest = rest.replace(whole, "");
  }
  const ids = (rest.match(/#[\w-]+/g) ?? []).length;
  const classes = (rest.match(/\.[\w-]+|:[\w-]+|\[[^\]]*\]/g) ?? []).length;
  const elements = (rest.match(/(?:^|[\s>+~])[a-z][\w-]*/g) ?? []).length;
  return [ids + extra[0], classes + extra[1], elements + extra[2]];
}
const beats = (a: string, aAt: number, b: string, bAt: number) => {
  const [x, y] = [specificity(a), specificity(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return aAt > bAt;
};

describe("the landing page's focus ring", () => {
  it("counts specificity the way the browser does", () => {
    expect(specificity(".landing :is(a, button, select, summary):focus-visible")).toEqual([
      0, 2, 1,
    ]);
    expect(specificity(".lp-button-light:focus-visible")).toEqual([0, 2, 0]);
    expect(
      beats(".lp-button-light:focus-visible", 9, ".landing :is(a, button):focus-visible", 1),
    ).toBe(false);
  });

  it("is drawn in the page's ink on every light-filled control, by a rule that wins", () => {
    const page = rules.find((rule) => /^\.landing :is\(.*\):focus-visible$/.test(rule.selector));
    expect(page?.body).toMatch(/outline/);
    const light = rules.filter((rule) => /background:\s*var\(--lp-ink\)/.test(rule.body));
    expect(light.length).toBeGreaterThan(0);
    for (const { selector } of light) {
      const focus = rules.find(
        (rule) =>
          rule.selector.endsWith(`${selector}:focus-visible`) &&
          /outline-color:\s*var\(--lp-ink\)/.test(rule.body),
      );
      expect(focus, `${selector} needs its own focus ring colour`).toBeDefined();
      if (focus === undefined || page === undefined) continue;
      expect(
        beats(focus.selector, focus.at, page.selector, page.at),
        `${focus.selector} must outrank ${page.selector}`,
      ).toBe(true);
    }
  });
});

/** A colour written as a value rather than a token. */
const COLOUR =
  /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(|(?<![\w-])(?:white|black)(?![\w-])/g;

describe("the landing page's colours", () => {
  it("are named once, on `.landing`, so the docs that wear its classes follow them", () => {
    // The docs reuse these classes and keep literals out of their own files
    // (`docs/docs-page.test.tsx`); a literal here would reach them unseen. The booking page is a
    // picture of somebody's app, in that app's own palette, and a mask's black is a shape, not a
    // colour.
    const offenders = rules.flatMap(({ selector, body }) => {
      if (selector === ".landing" || /\.lp-booking/.test(selector)) return [];
      const colours = body.replace(/mask-image:[^;]*;/g, "").match(COLOUR);
      return (colours ?? []).map((colour) => `${selector}: ${colour}`);
    });
    expect(rules.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  it("writes no colour at all in the rows' own stylesheets", () => {
    for (const file of ["features.css", "computer-art.css", "benchmark.css"])
      expect(sheet(file).match(COLOUR), file).toBeNull();
  });
});

/** Every stylesheet the landing page's own motion is written in. The example apps' sheets
 *  (`ledger-app.css`, `launch-preview.css`) are pictures of somebody else's app, and keep its motion. */
const MOTION_SHEETS = [
  "landing.css",
  "features.css",
  "demo.css",
  "computer-art.css",
  "benchmark.css",
];
const sheet = (file: string) =>
  readFileSync(join(import.meta.dirname, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Where the block opened by `opening` starts and ends in `text`, by counting braces; [-1, -1]
 *  when there is none. */
function blockOf(text: string, opening: string): [number, number] {
  const start = text.indexOf(opening);
  if (start < 0) return [-1, -1];
  let depth = 0;
  for (let at = text.indexOf("{", start); at < text.length; at++) {
    if (text[at] === "{") depth++;
    if (text[at] === "}" && --depth === 0) return [start, at];
  }
  return [start, text.length];
}

describe("the landing page's motion", () => {
  it("moves only opacity and transform in any animation it defines", () => {
    // Anything else animates layout or paint: a shift a reader sees as the page jumping.
    for (const file of MOTION_SHEETS) {
      for (const [, name, body = ""] of sheet(file).matchAll(
        /@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g,
      )) {
        const properties = [...body.matchAll(/([\w-]+)\s*:/g)].map(([, property]) => property);
        expect(properties.length, `${file} ${name}`).toBeGreaterThan(0);
        for (const property of properties)
          expect(["opacity", "transform"], `${file} ${name}: ${property}`).toContain(property);
      }
    }
  });

  it("brings the hero in, in reading order, on the page's one ease", () => {
    const css = sheet("landing.css");
    const delay = (selector: string) => {
      const rule = rules.find((candidate) => candidate.selector === selector);
      return Number(rule?.body.match(/--rise-delay:\s*(\d+)ms/)?.[1] ?? 0);
    };
    expect(
      [
        ".lp-rise",
        ".lp-hero h1 > span:nth-child(2)",
        ".lp-hero > p.lp-rise",
        ".lp-hero > .lp-actions.lp-rise",
        ".lp-hero > .lp-hero-replay.lp-rise",
        ".lp-hero > .lp-hero-wall.lp-rise",
      ].map(delay),
    ).toEqual([0, 90, 220, 320, 380, 440]);
    expect(css).toMatch(/--lp-ease:\s*cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
    expect(css).toMatch(/animation:\s*lp-rise [^;]*var\(--lp-ease\)[^;]*both/);
    // The demos' arrivals use the same curve, written out in script.
    const arrivals = readFileSync(join(import.meta.dirname, "./use-arrivals.ts"), "utf8");
    expect(arrivals).toContain('"cubic-bezier(0.22, 1, 0.36, 1)"');
  });

  it("stands everything still for a reader who asked for no motion", () => {
    const css = sheet("landing.css");
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.landing \*[\s\S]*animation:\s*none !important/);
    expect(reduced).toMatch(/transition:\s*none !important/);
  });

  it("shows the hero where it ends up to a page without script", () => {
    // A crawler or a screenshot tool that never advances the clock would otherwise hold the
    // headline at its first, invisible frame.
    const page = readFileSync(join(import.meta.dirname, "./landing.tsx"), "utf8");
    const noscript = page.slice(page.indexOf("<noscript>"), page.indexOf("</noscript>"));
    expect(noscript).toContain(".lp-rise { animation: none !important; }");
  });

  it("moves only opacity and transform in its transitions, on the page's ease", () => {
    // Colours may change on hover; nothing else may move, and what moves uses the one curve.
    // The booking page is somebody's app, with its own.
    const colour = ["color", "background-color", "border-color"];
    for (const file of ["landing.css", "computer-art.css", "benchmark.css"]) {
      const sheetRules = [...sheet(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
      for (const [, selector = "", body = ""] of sheetRules) {
        if (/\.lp-booking/.test(selector)) continue;
        const declared = body.match(/(?:^|;)\s*transition:\s*([^;]+)/)?.[1];
        if (declared === undefined || declared.trim().startsWith("none")) continue;
        for (const entry of declared.split(",")) {
          const [property = "", , easing = ""] = entry.trim().split(/\s+(?![^(]*\))/);
          const where = `${file} ${selector.trim()}: ${entry.trim()}`;
          expect([...colour, "opacity", "transform"], where).toContain(property);
          if (!colour.includes(property)) expect(easing, where).toBe("var(--lp-ease)");
        }
      }
    }
  });

  it("shows, under reduced motion, everything it hides while waiting to reveal", () => {
    // Hidden means faded out or flattened to nothing; each needs a rule under the query that
    // puts it back, selector by selector.
    let hidden = 0;
    for (const file of ["landing.css", "benchmark.css"]) {
      const text = sheet(file);
      const [from, to] = blockOf(text, "@media (prefers-reduced-motion: reduce)");
      const sheetRules = [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
        // A selector list, split on the commas between selectors but not those inside `:is()`.
        selectors: (match[1] ?? "").split(/,(?![^(]*\))/).map((part) => part.trim()),
        body: match[2] ?? "",
        reduced: (match.index ?? 0) > from && (match.index ?? 0) < to,
      }));
      for (const { selectors, body, reduced } of sheetRules) {
        if (reduced) continue;
        const faded = /opacity:\s*0\b/.test(body);
        const flat = /transform:[^;]*scaleY?\(0\)/.test(body);
        if (!faded && !flat) continue;
        for (const selector of selectors.filter((s) => s.includes('[data-reveal="pending"]'))) {
          hidden++;
          const answer = sheetRules.find(
            (rule) =>
              rule.reduced &&
              rule.selectors.includes(selector) &&
              (!faded || /opacity:\s*1\b/.test(rule.body)) &&
              (!flat || /transform:\s*none\b/.test(rule.body)),
          );
          expect(answer, `${file} ${selector} has no reduced-motion answer`).toBeDefined();
        }
      }
    }
    expect(hidden).toBeGreaterThan(5);
  });

  it("wakes the mark only once the hero has settled, for as long as one glance takes", () => {
    const ms = (text: string | undefined) => Number(text?.replace("ms", "") ?? Number.NaN);
    const wall = rules.find(({ selector }) => selector === ".lp-hero > .lp-hero-wall.lp-rise");
    const settles =
      ms(wall?.body.match(/--rise-delay:\s*(\d+ms)/)?.[1]) +
      ms(wall?.body.match(/--rise-ms:\s*(\d+ms)/)?.[1]);
    expect(HERO_SETTLED_MS).toBeGreaterThanOrEqual(settles);
    const glance = rules.find(({ selector }) =>
      selector.endsWith("[data-glance] .nap-mark .nap-mark-eyes"),
    );
    const [, duration = "", delay = ""] =
      glance?.body.match(/animation:\s*nap-glance\s+(\d+(?:\.\d+)?s)\s+\S+\s+(\d+ms)\s+1/) ?? [];
    expect(duration).not.toBe("");
    expect(GLANCE_MS).toBeGreaterThanOrEqual(Number.parseFloat(duration) * 1000 + ms(delay));
  });
});
