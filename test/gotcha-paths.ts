/**
 * Keeps every repository path a gotchas file names pointing at something that exists.
 *
 * `docs/gotchas/` explains *why* code is shaped the way it is, and it does that by naming the
 * code: `apps/web/src/glow/lit-box.tsx`, `use-pulse.ts`, `src/boot.ts`. Nothing else follows those
 * names, so when a file is deleted or renamed the rule about it goes on citing it. `web.md` named
 * `liquid/`, `morph-card.tsx`, `capabilities.tsx` and `geometry.ts` for months after each was gone,
 * and every gate passed. `test/doc-links.ts` covers citations *of* docs; this covers what the
 * gotchas cite.
 *
 * A backticked token is read as a path when it either starts at one of the repository's top-level
 * entries (`apps/…`, `docs/…`, `vitest.config.ts`), in which case it must exist exactly, or ends
 * in a source extension (`lit-box.tsx`, `src/boot.ts`), in which case some tracked path must end
 * with it. Everything else — routes, import specifiers, commands, globs — is not a path and is
 * left alone. A name that is illustrative rather than real goes in an allowlist with its reason.
 *
 * Kept pure, files in and dead names out, so it is tested against synthetic input as well as the
 * real tree.
 */

export type GotchaFile = { path: string; contents: string };

export type DeadPath = { path: string; line: number; cited: string };

const SOURCE_EXTENSION = /\.(tsx?|m?js|cjs|css|md|json|ya?ml|toml|py|sh|sql)$/;

/**
 * Not one file: placeholders, globs, routes, commands, URLs, relative paths, a bare extension
 * (`.test.ts`), and anything under `node_modules`, which is installed rather than tracked.
 */
const NOT_A_PATH =
  /[\s*<>{}$=?|@,;]|^\/|^~|^\.\.?\/|^[a-z]+:\/\/|^(\.[a-z]+)+$|(^|\/)node_modules(\/|$)/;

/** A trailing `:12` or `:12-30` line reference, or an `#anchor`, is not part of the name. */
const LOCATION = /(?::\d+(?:-\d+)?|#.*)$/;

export function findDeadGotchaPaths(
  files: readonly GotchaFile[],
  tracked: readonly string[],
  allowed: ReadonlyMap<string, string>,
): DeadPath[] {
  const exact = new Set(tracked);
  for (const path of tracked) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) exact.add(parts.slice(0, end).join("/"));
  }
  const topLevel = new Set(tracked.map((path) => path.split("/")[0] ?? ""));

  const dead: DeadPath[] = [];
  for (const file of files) {
    file.contents.split("\n").forEach((text, index) => {
      for (const match of text.matchAll(/`([^`\n]+)`/g)) {
        const cited = (match[1] ?? "").replace(LOCATION, "").replace(/\/$/, "");
        if (cited === "" || NOT_A_PATH.test(cited) || allowed.has(cited)) continue;
        const first = cited.split("/")[0] ?? "";
        // An ADR is cited by its number, `docs/adr/0023`, which names the one file it begins.
        const resolves = topLevel.has(first)
          ? exact.has(cited) || tracked.some((path) => path.startsWith(`${cited}-`))
          : SOURCE_EXTENSION.test(cited)
            ? tracked.some((path) => path === cited || path.endsWith(`/${cited}`))
            : true;
        if (!resolves) dead.push({ path: file.path, line: index + 1, cited });
      }
    });
  }
  return dead;
}
