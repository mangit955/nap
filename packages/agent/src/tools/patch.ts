/**
 * The patch format GPT models are trained to edit with, parsed and applied here.
 *
 * It is not a unified diff: hunks carry no line numbers, only context, and a file section says
 * outright whether it adds, updates, moves or deletes. That is what makes it robust to a model
 * that cannot count lines, and it is why applying one is a search rather than an offset.
 *
 * Every section is parsed and every hunk located before anything is written, so a patch whose
 * third hunk does not match changes no file at all. Runtime write/delete failures can leave a
 * partial patch; its result and change events report what actually completed.
 *
 * Matching tolerates what models get wrong without changing what they meant — trailing
 * whitespace first, then indentation — and nothing looser. A hunk that matches only after both
 * are ignored is still applied at a unique, ordered location, or not at all.
 *
 * What is forgiven in matching is never written back: a context line keeps the file's own text,
 * and the lines a hunk adds take the file's line ending, so a patch changes only the lines it
 * meant to change.
 */

import { posix } from "node:path";
import type { Result } from "@nap/shared/result";
import { shellQuote } from "@nap/shared/shell";
import { failed, type ToolContext, type ToolOutcome } from "./context.ts";
import { PROJECT_ROOT, type ToolArgs } from "./definitions.ts";
import { emitChange, exactText } from "./files.ts";

export type Hunk = {
  /** The `@@` line's text, which names a line to find before looking for the context. */
  anchor: string | null;
  before: string[];
  after: string[];
  /**
   * For each `after` line, the index of the `before` line it repeats when it is a context line,
   * or null when the hunk adds it. Absent, every `after` line counts as the hunk's own text.
   */
  context?: (number | null)[];
  /** `*** End of File` followed it: the context must be the file's last lines. */
  atEnd: boolean;
};

export type PatchSection =
  | { kind: "add"; path: string; contents: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo: string | null; hunks: Hunk[] };

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const END_OF_FILE = "*** End of File";
const BOM = "\uFEFF";

export function parsePatch(text: string): Result<PatchSection[], string> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // Some models fence the patch or wrap it in a heredoc; the markers inside are what count.
  const start = lines.findIndex((line) => line.trim() === BEGIN);
  const stop = lines.findLastIndex((line) => line.trim() === END);
  if (start === -1) return { ok: false, error: `The patch must start with "${BEGIN}".` };
  if (stop <= start) return { ok: false, error: `The patch must end with "${END}".` };

  const sections: PatchSection[] = [];
  let i = start + 1;
  while (i < stop) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (line.startsWith(ADD)) {
      const path = line.slice(ADD.length).trim();
      const body: string[] = [];
      i += 1;
      while (i < stop && !isHeader(lines[i] ?? "")) {
        const added = lines[i] ?? "";
        if (!added.startsWith("+"))
          return { ok: false, error: `Every line of an added file starts with "+" (${path}).` };
        body.push(added.slice(1));
        i += 1;
      }
      sections.push({
        kind: "add",
        path,
        contents: body.length === 0 ? "" : `${body.join("\n")}\n`,
      });
      continue;
    }
    if (line.startsWith(DELETE)) {
      sections.push({ kind: "delete", path: line.slice(DELETE.length).trim() });
      i += 1;
      continue;
    }
    if (line.startsWith(UPDATE)) {
      const path = line.slice(UPDATE.length).trim();
      i += 1;
      let moveTo: string | null = null;
      if ((lines[i] ?? "").startsWith(MOVE)) {
        moveTo = (lines[i] ?? "").slice(MOVE.length).trim();
        i += 1;
      }
      const hunks: Hunk[] = [];
      let current: Required<Hunk> | null = null;
      while (i < stop && !isHeader(lines[i] ?? "")) {
        const body = lines[i] ?? "";
        if (body.startsWith("@@")) {
          current = {
            anchor: body.slice(2).trim() || null,
            before: [],
            after: [],
            context: [],
            atEnd: false,
          };
          hunks.push(current);
        } else if (body.trim() === END_OF_FILE) {
          if (current === null)
            return { ok: false, error: `"${END_OF_FILE}" outside a hunk (${path}).` };
          current.atEnd = true;
        } else {
          // The first hunk may omit its `@@` line; a blank line is unchanged context, since
          // models routinely drop the single space that should prefix it.
          if (current === null) {
            current = { anchor: null, before: [], after: [], context: [], atEnd: false };
            hunks.push(current);
          }
          const marker = body[0] ?? " ";
          const content = body.slice(1);
          if (marker === " " || body === "") {
            current.context.push(current.before.length);
            current.before.push(content);
            current.after.push(content);
          } else if (marker === "-") current.before.push(content);
          else if (marker === "+") {
            current.context.push(null);
            current.after.push(content);
          } else
            return {
              ok: false,
              error: `Hunk lines start with " ", "-" or "+"; got ${JSON.stringify(body)} in ${path}.`,
            };
        }
        i += 1;
      }
      if (hunks.length === 0 && moveTo === null)
        return { ok: false, error: `"${UPDATE}${path}" has no changes.` };
      sections.push({ kind: "update", path, moveTo, hunks });
      continue;
    }
    return { ok: false, error: `Expected a file header, got ${JSON.stringify(line)}.` };
  }
  if (sections.length === 0) return { ok: false, error: "The patch changes no files." };
  return { ok: true, value: sections };
}

function isHeader(line: string): boolean {
  return line.startsWith(ADD) || line.startsWith(DELETE) || line.startsWith(UPDATE);
}

/** The levels of forgiveness, strictest first. Each is tried over the whole file before the next. */
const NORMALIZERS: readonly ((line: string) => string)[] = [
  (line) => line,
  (line) => line.trimEnd(),
  (line) => line.trim(),
];

/** A line of the file, its ending held apart so a line the hunk adds can be given the file's. */
type Line = { text: string; ending: Ending };
type Ending = "\r\n" | "\n" | "";

/**
 * Applies one file's hunks in order, each searched for after the end of the one before.
 *
 * Returns the new text or which hunk could not be placed, quoting its context so the model can
 * see what it claimed the file said.
 *
 * Only `-` and `+` lines change the file. A context line is written as the file has it, since the
 * hunk may have matched it only once whitespace was set aside. A line the hunk adds takes the
 * ending its `-` lines share, or, when it removes none, the ending of the context it sits in or
 * the line it is inserted beside; where those disagree, the file's commoner ending. So a CRLF
 * file stays CRLF: patch text reaches here with its own CRLFs already turned to LF.
 *
 * A leading BOM is the file's, not its first line's, so it is set aside while hunks are placed
 * and put back in front: a hunk that replaces line one would otherwise drop it. No text read
 * shows the BOM (`readFile` strips it), so a U+FEFF a hunk types at the start of a new first line
 * is that same BOM copied out of terminal output, and is dropped rather than written twice.
 */
export function applyHunks(text: string, hunks: readonly Hunk[]): Result<string, string> {
  const bom = text.startsWith(BOM) ? BOM : "";
  const original = text.slice(bom.length);
  const finalNewline = original === "" || original.endsWith("\n");
  const lines = splitLines(original);
  const commonest = commonestEnding(lines);
  let cursor = 0;
  for (const [index, hunk] of hunks.entries()) {
    // Matching sees each line as it has always been seen, a CRLF line with its `\r`, so a CRLF
    // file is matched by the trailing-whitespace level as before.
    const keys = lines.map((line) => (line.ending === "\r\n" ? `${line.text}\r` : line.text));
    let from = cursor;
    if (hunk.anchor !== null) {
      const anchor = find(keys, [hunk.anchor], cursor, false);
      if (anchor === undefined)
        return { ok: false, error: `Hunk ${index + 1}: could not find the line "${hunk.anchor}".` };
      from = anchor + 1;
    }
    let at: number;
    let neighbours: readonly Line[];
    if (hunk.before.length === 0) {
      // A pure insertion with no context goes where the anchor put it, or at the end, and takes
      // the ending of the line before it, or of the line after when it opens the file.
      at = hunk.anchor === null || hunk.atEnd ? lines.length : from;
      neighbours = at === 0 ? lines.slice(0, 1) : lines.slice(at - 1, at);
    } else {
      const found = find(keys, hunk.before, from, hunk.atEnd);
      if (found === undefined)
        return {
          ok: false,
          error: `Hunk ${index + 1}: these lines are not in the file${hunk.anchor === null ? "" : ` after "${hunk.anchor}"`}:\n${hunk.before.join("\n")}`,
        };
      at = found;
      const matched = lines.slice(at, at + hunk.before.length);
      const quoted = new Set(hunk.context);
      const removed = matched.filter((_, offset) => !quoted.has(offset));
      neighbours = removed.length > 0 ? removed : matched;
    }
    const ending = sharedEnding(neighbours) ?? commonest;
    const written = hunk.after.map((typed, offset): Line => {
      const quoted = hunk.context?.[offset];
      const kept = quoted === null || quoted === undefined ? undefined : lines[at + quoted];
      if (kept !== undefined) return kept;
      return { text: bom !== "" && at + offset === 0 ? withoutBom(typed) : typed, ending };
    });
    lines.splice(at, hunk.before.length, ...written);
    cursor = at + written.length;
  }
  const last = lines.length - 1;
  // The file keeps ending with a newline or without one, whichever line now comes last. A line
  // that was last without one and now has lines after it takes the file's commoner ending, unless
  // it already ends in a lone `\r`: then only the `\n` is missing, and adding a whole CRLF
  // would write `\r\r\n`.
  const terminator = (line: Line): string =>
    line.ending || (line.text.endsWith("\r") ? "\n" : commonest);
  return {
    ok: true,
    value:
      bom +
      lines
        .map((line, i) => (i === last && !finalNewline ? line.text : line.text + terminator(line)))
        .join(""),
  };
}

function splitLines(text: string): Line[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const unterminated = parts.pop() ?? "";
  const lines = parts.map(
    (part): Line =>
      part.endsWith("\r")
        ? { text: part.slice(0, -1), ending: "\r\n" }
        : { text: part, ending: "\n" },
  );
  if (unterminated !== "") lines.push({ text: unterminated, ending: "" });
  return lines;
}

/**
 * The ending a file mostly uses, LF on a tie: a mixed file has no single ending, so a line the
 * hunk adds where its neighbours disagree follows the file's majority.
 */
function commonestEnding(lines: readonly Line[]): Ending {
  const crlf = lines.filter((line) => line.ending === "\r\n").length;
  const lf = lines.filter((line) => line.ending === "\n").length;
  return crlf > lf ? "\r\n" : "\n";
}

/** The one ending all these lines share, ignoring a last line that has none. */
function sharedEnding(lines: readonly Line[]): Ending | undefined {
  const endings = new Set(lines.map((line) => line.ending).filter((ending) => ending !== ""));
  return endings.size === 1 ? [...endings][0] : undefined;
}

function withoutBom(line: string): string {
  let start = 0;
  while (line.startsWith(BOM, start)) start += BOM.length;
  return line.slice(start);
}

/**
 * The first place at or after `from` where `wanted` appears, at the strictest level that finds
 * it. `atEnd` requires the match to finish on the file's last line.
 */
function find(
  lines: readonly string[],
  wanted: readonly string[],
  from: number,
  atEnd: boolean,
): number | undefined {
  for (const normalize of NORMALIZERS) {
    const target = wanted.map(normalize);
    const last = lines.length - target.length;
    for (let start = atEnd ? last : from; start >= from && start <= last; start += 1) {
      if (target.every((line, offset) => normalize(lines[start + offset] ?? "") === line))
        return start;
    }
  }
  return undefined;
}

/**
 * `known` is whether the turn may count the written file as one it has seen whole: true for a
 * file the patch creates, and for an update only when the turn already knew the file — hunks prove
 * only the lines they quote (see the ledger).
 */
type Planned = { path: string; before: string | null; after: string | null; known: boolean };

export async function applyPatch(
  args: ToolArgs<"apply_patch">,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const parsed = parsePatch(args.patch);
  if (!parsed.ok) return { ok: false, output: `${parsed.error} Nothing was changed.` };

  // Every file is read and every hunk placed before the first write.
  const planned: Planned[] = [];
  for (const section of parsed.value) {
    const path = resolve(section.path);
    // Each section reads the tree as it was, so a second section on the same file would undo
    // the first. Models write one section per file; refusing the other shape keeps that true.
    if (planned.some((change) => change.path === path))
      return refuse(`${path} appears in more than one section. Put all its changes in one.`);
    const read = await ctx.sandbox.readFileBytes(ctx.sandboxId, path);
    if (!read.ok && read.error.code !== "file_not_found") return failed(read.error);
    const bytes = read.ok ? read.value : null;

    if (section.kind === "add") {
      if (bytes !== null) return refuse(`${path} already exists. Update it instead of adding it.`);
      planned.push({ path, before: null, after: section.contents, known: true });
      continue;
    }
    if (bytes === null) return refuse(`${path} does not exist.`);
    if (section.kind === "delete") {
      // Deleting rewrites no bytes, so a file that is not UTF-8 may go; its text is only the diff.
      const before = exactText(bytes) ?? new TextDecoder().decode(bytes);
      planned.push({ path, before, after: null, known: false });
      continue;
    }
    // Hunks are placed in decoded text and the whole text is written back, so a lossy decode
    // would rewrite bytes no hunk touched. Refused here, while nothing has been written yet.
    const existing = exactText(bytes);
    if (existing === null)
      return refuse(
        `${path} is not valid UTF-8 text, so it cannot be patched. Move or change it in the terminal, with a command that keeps its bytes.`,
      );
    const applied = applyHunks(existing, section.hunks);
    if (!applied.ok) return refuse(`${path}: ${applied.error}`);
    const known = ctx.ledger === undefined || ctx.ledger.knows(path);
    if (section.moveTo === null)
      planned.push({ path, before: existing, after: applied.value, known });
    else {
      const target = resolve(section.moveTo);
      if (planned.some((change) => change.path === target))
        return refuse(`${target} appears in more than one section. Put all its changes in one.`);
      const occupied = await ctx.sandbox.readFile(ctx.sandboxId, target);
      if (occupied.ok) return refuse(`${target} already exists, so ${path} cannot move there.`);
      if (occupied.error.code !== "file_not_found") return failed(occupied.error);
      planned.push({ path: target, before: null, after: applied.value, known });
      planned.push({ path, before: existing, after: null, known: false });
    }
  }

  const completed: string[] = [];
  const stopped = (message: string): ToolOutcome => ({
    ok: false,
    output: [...completed, message].join("\n"),
  });
  for (const change of planned) {
    if (ctx.signal?.aborted) return stopped("Patch cancelled before the next change.");
    if (change.after === null) {
      const removed = await ctx.sandbox.exec(ctx.sandboxId, `rm -f -- ${shellQuote(change.path)}`);
      if (!removed.ok) return stopped(failed(removed.error).output);
      if (removed.value.exitCode !== 0)
        return stopped(
          removed.value.stderr ||
            `Could not delete ${change.path}: exit code ${removed.value.exitCode}.`,
        );
      ctx.ledger?.forget(change.path);
    } else {
      const written = await ctx.sandbox.writeFile(ctx.sandboxId, change.path, change.after);
      if (!written.ok) return stopped(failed(written.error).output);
      if (change.known) ctx.ledger?.remember(change.path);
    }
    emitChange(ctx, change.path, change.before, change.after);
    completed.push(
      `${change.after === null ? "Deleted" : change.before === null ? "Added" : "Updated"} ${change.path}`,
    );
  }

  return {
    ok: true,
    output: completed.join("\n"),
  };
}

function resolve(path: string): string {
  return posix.resolve(PROJECT_ROOT, path);
}

function refuse(reason: string): ToolOutcome {
  return {
    ok: false,
    output: `${reason} Nothing was changed; fix the patch and send all of it again.`,
  };
}
