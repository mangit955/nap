import { posix } from "node:path";

/**
 * Keeps every `docs/…` file a file cites (from the root, or `../`-relative in code), every relative
 * link or embed in a Markdown or HTML file, and every literal URL to a file on this repository's
 * `main`, pointing at a file that exists. And keeps `docs/media/` holding only what a live file
 * embeds. URLs built from a template, and links to folders, are not followed.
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
const CHECKED = /(\.(ts|tsx|js|mjs|css|md|html|ya?ml|toml|py|json|sh)|^Dockerfile|\.env\.example)$/;

/** What `docs/` holds: writing, reports, logs, pages and media. Code is never there. */
const DOC_FILE = String.raw`\.(?:md|jsonl?|txt|log|csv|html|png|jpe?g|gif|webp|svg|mp4|webm|mov|pdf)\b`;

/**
 * A path to a file under `docs/`: from the repository root, or climbing to it with `../` as code
 * reads a fixture by `new URL("../../docs/…", import.meta.url)`. The lookbehind keeps out paths
 * that only end in one, such as `node_modules/next/dist/docs/…` or `apps/web/src/docs/…`.
 *
 * Plain text naming a file that has left `main` therefore fails; name an archived file through a
 * link to its URL at the tag, whose text is not read (below).
 */
const CITATION = new RegExp(String.raw`(?<![\w./-])(?:\.\.\/)*docs\/[\w./-]+?${DOC_FILE}`, "g");

/**
 * The text of a Markdown link to a URL: `[\`docs/X.md\`](https://…/pre-slim-2026-12/docs/X.md)`
 * names an archived path on purpose, and its target, not its text, is where it leads.
 */
const URL_LINK_TEXT = /\[[^\]]*\]\((?=[a-z]+:)/g;

/**
 * In a Markdown file or a `docs/` page, a link, image or HTML `src`/`href` to another file, which resolves
 * against the linking file's own folder. A `:` marks a URL and is left alone; the target stops at
 * `#`, `?` or a space before a link title, so none of those is read as part of the name.
 */
const RELATIVE_LINK =
  /(?:\]\(|(?:src|href)=["'])([^)"'\s#?:]+\.[A-Za-z0-9]+)(?:[#?][^)"'\s]*)?(?:\s+"[^"]*")?[)"']/g;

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
    const cited = [...text.replace(URL_LINK_TEXT, "](").matchAll(CITATION)].map(([path]) =>
      path.startsWith("../") ? posix.normalize(posix.join(folder, path)) : path,
    );
    for (const match of text.matchAll(MAIN_URL)) cited.push(match[1] ?? "");
    // Markdown anywhere; HTML only in `docs/`, since an app's page links its own build output.
    if (file.path.endsWith(".md") || /^docs\/.*\.html$/.test(file.path)) {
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
