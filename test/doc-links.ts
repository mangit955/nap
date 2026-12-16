import { posix } from "node:path";

/**
 * Keeps every `docs/…` file a file cites, every relative link or embed in a Markdown file, and
 * every link to this repository's `main` by URL, pointing at a file that exists. And keeps
 * `docs/media/` holding only what a live file embeds.
 *
 * Comments and docs here send the reader to the reasoning by path — "see `docs/gotchas/model.md`"
 * — and nothing else ever follows those paths. Splitting `docs/GOTCHAS.md` into one file per area
 * left three such citations in code pointing at a file that was gone, and every gate passed: a
 * comment is not compiled, linted for links, or tested. The same split moved seventeen relative
 * links one folder down without rewriting them, so `[…](compaction.md)` written beside
 * `docs/compaction.md` came to mean `docs/gotchas/compaction.md`. Both shapes are checked, and so
 * are images and other files, since moving proof off `main` to tag `pre-slim-2026-12` left the
 * README's embeds and a dozen links pointing at files that had gone.
 *
 * `docs/media/` is the one media folder left on `main`. Proof goes to `pr-assets/<topic>` branches
 * and old proof to the tag, so a file there that nothing embeds is a second archive starting.
 *
 * Historical records are exempt. They describe the repository as it was when they were written,
 * and rewriting their paths would make them say something they did not.
 *
 * Kept pure — files in, dead citations out — so it can be tested against synthetic input as well
 * as against the real tree.
 */

export type CitingFile = { path: string; contents: string };

export type DeadCitation = { path: string; line: number; cited: string };

/** Records of how things were, left as written: the v1 plan. */
const HISTORICAL = [/^docs\/PLAN\.md$/];

/** This check and its test, which name dead paths on purpose to show them being caught. */
const SELF = /^test\/doc-links(\.test)?\.ts$/;

/** Text the repository writes by hand; generated, binary and vendored files cite nothing. */
const CHECKED = /(\.(ts|tsx|js|mjs|css|md|ya?ml|toml|py|json|sh)|^Dockerfile|\.env\.example)$/;

/** What `docs/` holds: writing, reports, pages and media. Code is never there. */
const DOC_FILE = String.raw`\.(?:md|json|html|png|jpe?g|gif|webp|svg|mp4|webm|mov|pdf)\b`;

/**
 * A repository-root path to a file under `docs/`. The lookbehind keeps out paths that only end in
 * one, such as `node_modules/next/dist/docs/…` or `apps/web/src/docs/…`.
 */
const CITATION = new RegExp(String.raw`(?<![\w./-])docs\/[\w./-]+?${DOC_FILE}`, "g");

/**
 * The text of a Markdown link to a URL: `[\`docs/X.md\`](https://…/pre-slim-2026-12/docs/X.md)`
 * names an archived path on purpose, and its target, not its text, is where it leads.
 */
const URL_LINK_TEXT = /\[[^\]]*\]\((?=[a-z]+:)/g;

/**
 * In a Markdown file, a link, image or HTML `src`/`href` to another file, which resolves against
 * the linking file's own folder. A `:` marks a URL and is left alone; the target stops at `#` or
 * `?`, so an anchor or query is not read as part of the name.
 */
const RELATIVE_LINK = /(?:\]\(|(?:src|href)=")([^)"\s#?:]+\.[A-Za-z0-9]+)(?:[#?][^)"\s]*)?[)"]/g;

/**
 * A URL to a file on this repository's `main`, as the README links its video: GitHub's page and
 * raw forms, and jsDelivr's. It is a citation like any other and breaks the same way.
 */
const MAIN_URL =
  /(?:github\.com\/mangit955\/nap\/(?:blob|raw)\/main|raw\.githubusercontent\.com\/mangit955\/nap\/main|cdn\.jsdelivr\.net\/gh\/mangit955\/nap@main)\/([\w./-]+\.[A-Za-z0-9]+)/g;

/** The one folder of media on `main`; see the header. */
export const MEDIA_DIR = "docs/media/";

export function isCheckedPath(path: string): boolean {
  return (
    CHECKED.test(path) && !SELF.test(path) && !HISTORICAL.some((pattern) => pattern.test(path))
  );
}

/** Every repository path a checked file cites, with the line it is on. */
function citations(file: CitingFile): { line: number; cited: string }[] {
  if (!isCheckedPath(file.path)) return [];
  const folder = posix.dirname(file.path);
  return file.contents.split("\n").flatMap((text, index) => {
    const cited = [...text.replace(URL_LINK_TEXT, "](").matchAll(CITATION)].map((m) => m[0]);
    for (const match of text.matchAll(MAIN_URL)) cited.push(match[1] ?? "");
    if (file.path.endsWith(".md")) {
      for (const match of text.matchAll(RELATIVE_LINK)) {
        const target = match[1] ?? "";
        // `/…` is a site path, not a file. Anything else is resolved from this file's folder,
        // as a Markdown renderer resolves it, even when it starts with `docs/`.
        if (!target.startsWith("/")) cited.push(posix.normalize(posix.join(folder, target)));
      }
    }
    // A root-relative `src="docs/…"` is both a citation and a link: report it once.
    return [...new Set(cited)].map((path) => ({ line: index + 1, cited: path }));
  });
}

export function findDeadCitations(
  files: CitingFile[],
  exists: (path: string) => boolean,
): DeadCitation[] {
  return files.flatMap((file) =>
    citations(file)
      .filter(({ cited }) => !exists(cited))
      .map(({ line, cited }) => ({ path: file.path, line, cited })),
  );
}

/** The files under `docs/media/` that no checked file cites, links or embeds. */
export function findUnusedMedia(files: CitingFile[], media: string[]): string[] {
  const cited = new Set(files.flatMap((file) => citations(file).map(({ cited }) => cited)));
  return media.filter((path) => path.startsWith(MEDIA_DIR) && !cited.has(path));
}
