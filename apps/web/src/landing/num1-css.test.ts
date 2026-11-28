import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The front page's motion promises two things (`num1.css`): it costs the scroll nothing, because
 * it animates only what the compositor can move on its own, and a reader who asked for reduced
 * motion gets none of it and has nothing held back waiting for it.
 *
 * Both are invisible to a component test — jsdom applies no stylesheet and runs no animation — and
 * a breach of either looks fine on the machine of whoever made it. So they are read from source.
 */
const SHEETS = ["./num1.css", "./showcase/showcase.css"].map((path) => ({
  path,
  css: readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""),
}));

/** Every rule, with the at-rules it sits inside, innermost last. */
function rules(css: string): { selector: string; body: string; within: string[] }[] {
  const found: { selector: string; body: string; within: string[] }[] = [];
  const stack: string[] = [];
  let buffer = "";
  for (const char of css) {
    if (char === "{") {
      stack.push(buffer.trim());
      buffer = "";
    } else if (char === "}") {
      const selector = stack.pop() ?? "";
      if (!selector.startsWith("@") && buffer.trim() !== "") {
        found.push({ selector, body: buffer, within: [...stack] });
      }
      buffer = "";
    } else {
      buffer += char;
    }
  }
  return found;
}

const ALL = SHEETS.flatMap(({ path, css }) => rules(css).map((rule) => ({ ...rule, path })));
const NO_PREFERENCE = "@media (prefers-reduced-motion: no-preference)";

describe("the front page's motion", () => {
  it("is found at all, so the checks below cannot pass on nothing", () => {
    expect(ALL.filter((rule) => /\banimation:/.test(rule.body)).length).toBeGreaterThan(4);
    expect(ALL.filter((rule) => /\btransition:/.test(rule.body)).length).toBeGreaterThan(2);
    expect(ALL.some((rule) => rule.selector === '.nap-reveal[data-reveal="pending"]')).toBe(true);
    expect(
      ALL.filter((rule) => rule.within.some((at) => at.startsWith("@keyframes"))).length,
    ).toBeGreaterThan(4);
  });

  it("plays only for readers who have not asked for less of it", () => {
    for (const rule of ALL.filter((each) =>
      /(?:^|[;\s])(?:animation|transition)(?:-[\w-]+)?\s*:|scroll-behavior:\s*smooth/.test(
        each.body,
      ),
    )) {
      expect(rule.within, `${rule.path}: ${rule.selector}`).toContain(NO_PREFERENCE);
    }
  });

  it("holds nothing back for readers who have", () => {
    // A rule that hides something until it is played must sit where the playing does.
    // Any selector keyed on the reveal, however it is written (`pending` quoted or not, or
    // `:not([data-reveal="in"])`), changes what is shown before it plays.
    for (const rule of ALL.filter((each) => each.selector.includes("data-reveal"))) {
      expect(rule.within, `${rule.path}: ${rule.selector}`).toContain(NO_PREFERENCE);
    }
  });

  it("transitions only opacity and transform", () => {
    // The shorthand names the property first in each comma-separated part; the longhand lists
    // only properties. Commas inside `cubic-bezier(…)` do not separate transitions.
    const named = (rule: (typeof ALL)[number]) => [
      ...[...rule.body.matchAll(/(?:^|[;\s])transition\s*:([^;]*)/g)].flatMap(([, value = ""]) =>
        value.split(/,(?![^(]*\))/).map((part) => part.trim().split(/\s+/)[0]),
      ),
      ...[...rule.body.matchAll(/transition-property\s*:([^;]*)/g)].flatMap(([, value = ""]) =>
        value.split(",").map((part) => part.trim()),
      ),
    ];
    const transitioned = ALL.filter((rule) => named(rule).length > 0);
    expect(transitioned.length).toBeGreaterThan(2);
    for (const rule of transitioned) {
      for (const property of named(rule)) {
        expect(["opacity", "transform"], `${rule.path}: ${rule.selector}`).toContain(property);
      }
    }
  });

  it("animates only opacity and transform, which cost no layout", () => {
    const keyframes = ALL.filter((rule) => rule.within.some((at) => at.startsWith("@keyframes")));
    for (const frame of keyframes) {
      const properties = [...frame.body.matchAll(/([\w-]+)\s*:/g)].map(([, name]) => name);
      for (const property of properties) {
        expect(["opacity", "transform"], `${frame.path}: ${frame.within.at(-1)}`).toContain(
          property,
        );
      }
    }
  });
});

describe("the front page's focus ring", () => {
  it("is drawn on every link, in cobalt", () => {
    const ring = ALL.find((rule) => rule.selector === ".num1 :is(a, summary):focus-visible");
    expect(ring?.body).toMatch(/outline:\s*2px solid var\(--n1-blue\)/);
  });

  it("is drawn in the lighter blue on the dark band, where cobalt barely shows", () => {
    const band = ALL.find((rule) => rule.selector === ".num1 .n1-close a:focus-visible");
    expect(band?.body).toMatch(/outline-color:\s*var\(--n1-blue-hi\)/);
  });
});

describe("the front page's small text", () => {
  const token = (name: string) =>
    SHEETS[0]?.css.match(new RegExp(`--n1-${name}:\\s*(#[0-9a-f]{6})`))?.[1] ?? "";
  const luminance = (hex: string) => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
      const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [high = 0, low = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
  };

  // The labels, dates and captions are 10–12px, so the bar is WCAG's 4.5:1 for normal text, on
  // every ground they are drawn on: the paper, its grid lines, the stage and the cards.
  it.each(["paper", "grid-line", "paper-2", "card"])(
    "grey reads at 4.5:1 or more on %s",
    (ground) => {
      expect(token("ink-3")).toMatch(/^#/);
      expect(contrast(token("ink-3"), token(ground))).toBeGreaterThanOrEqual(4.5);
    },
  );

  // Green and red mark checks, "DONE" and amounts, all small, on the paper, the stage and cards.
  it.each([
    ["green", "paper"],
    ["green", "paper-2"],
    ["green", "card"],
    ["red", "paper"],
    ["red", "paper-2"],
    ["red", "card"],
  ])("%s reads at 4.5:1 or more on %s", (ink, ground) => {
    expect(token(ink)).toMatch(/^#/);
    expect(contrast(token(ink), token(ground))).toBeGreaterThanOrEqual(4.5);
  });
});
