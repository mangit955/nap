import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { PLACES } from "../settings/settings-places.ts";

/**
 * The settings pages are prerendered, so a click into settings is served from a static file and
 * a prefetched payload rather than rendered per request. A page that reads the request — its
 * `searchParams` prop, `headers()`, `cookies()`, `connection()` — makes its route dynamic again,
 * and the build reports that only as a changed symbol in a route table nobody reads.
 *
 * `?draft=` and `?github=` are read in the browser instead (`settings/settings-frame.tsx`), under
 * the Suspense boundary in `settings/layout.tsx` that `useSearchParams` needs to stay static.
 */

const SETTINGS = join(dirname(new URL(import.meta.url).pathname), "settings");
const REQUEST_READS = /\bsearchParams\b|\bheaders\(|\bcookies\(|\bconnection\(|\bdynamic\s*=/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : /\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")
        ? [join(dir, entry.name)]
        : [],
  );
}

describe("settings routes", () => {
  it("each have a place in the settings frame's rail and breadcrumb", () => {
    const routes = files(SETTINGS)
      .filter((file) => file.endsWith("page.tsx"))
      .map((file) => `/settings/${relative(SETTINGS, dirname(file))}`);
    expect(routes.sort()).toEqual(Object.keys(PLACES).sort());
  });

  it.each(files(SETTINGS).map((file) => [relative(SETTINGS, file), file]))(
    "%s does not read the request",
    (_name, file) => {
      expect(readFileSync(file, "utf8")).not.toMatch(REQUEST_READS);
    },
  );

  it("keep the frame's search-param read under a Suspense boundary", () => {
    expect(readFileSync(join(SETTINGS, "layout.tsx"), "utf8")).toMatch(
      /<Suspense[\s\S]*<SettingsFrame>/,
    );
  });
});
