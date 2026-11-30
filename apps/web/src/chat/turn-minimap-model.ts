/**
 * The turn minimap's arithmetic, kept free of the DOM so every rule in it can be tested in Node.
 *
 * The minimap is a column of short ticks at the chat's left edge, one per message the person
 * sent, and it is a rebuild of T3 Code's timeline minimap: every number below is T3's, read from
 * its shipped client (`ReadOnlyThreadTimeline`), except the hover card's third line, which is
 * Nap's. A **turn** here is what `CONTEXT.md` calls one: the person's prompt and everything the
 * agent did about it, up to their next prompt — repairs the checks started included.
 *
 * T3 measures rows of a virtualized list; Nap's transcript is not virtualized, so the component
 * measures each prompt bubble instead and hands this module the numbers. Bubbles are found by
 * key (`data-turn-prompt`), never by position, so a bubble drawn or removed elsewhere — the
 * optimistic copy, a steer — cannot shift every tick onto the wrong turn.
 */

import { plainText } from "./plain-text.ts";
import type { TranscriptItem } from "./transcript.ts";

/** The `data-turn-prompt` value of the optimistic bubble, which has no transcript key yet. */
export const PENDING_PROMPT = "pending";

export type TurnEntry = {
  /** The bubble's `data-turn-prompt` value: the transcript item's key, or `PENDING_PROMPT`. */
  id: string;
  userText: string | null;
  /** The last thing the agent said before the next prompt. */
  assistantText: string | null;
  /** Nap's line in the hover card: how much the turn did, and whether it ended badly. */
  toolCalls: number;
  filesChanged: number;
  ending: "failed" | "stopped" | undefined;
};

/** How much of a message a preview flattens; the card shows three lines at most. */
const PREVIEW_CHARS = 1500;

/** Markdown flattened to its words, whitespace collapsed, or null when nothing is left. */
export function previewText(markdown: string | null): string | null {
  if (markdown === null) return null;
  // Flattened before it is cut, so a link or emphasis that straddles the cut is still flattened;
  // the source is bounded first so a huge message costs no more than a long one.
  const text = plainText(markdown.slice(0, PREVIEW_CHARS * 4)).slice(0, PREVIEW_CHARS);
  return text.length > 0 ? text : null;
}

/**
 * One entry per prompt the person wrote, in order. A prompt the verifier wrote is not one: it is
 * the runtime quoting a check back at the model, and it belongs to the turn it is repairing.
 * `pending` is the optimistic prompt, drawn below the transcript until the log holds it.
 */
export function turnEntries(
  items: readonly TranscriptItem[],
  pending: string | undefined,
): TurnEntry[] {
  const entries: TurnEntry[] = [];
  let open: { entry: TurnEntry; files: Set<string> } | undefined;
  for (const item of items) {
    if (item.kind === "message" && item.from === "user") {
      open = {
        entry: {
          id: String(item.key),
          userText: item.text,
          assistantText: null,
          toolCalls: 0,
          filesChanged: 0,
          ending: undefined,
        },
        files: new Set(),
      };
      entries.push(open.entry);
      continue;
    }
    if (open === undefined) continue;
    const { entry, files } = open;
    if (item.kind === "message" && item.from === "agent") entry.assistantText = item.text;
    else if (item.kind === "step") {
      entry.toolCalls += 1;
      for (const file of item.files) files.add(file.path);
    } else if (item.kind === "files") for (const file of item.files) files.add(file.path);
    else if (item.kind === "turn-end")
      // The last ending wins: a failed turn a repair then fixed did not fail.
      entry.ending =
        item.outcome === "completed"
          ? undefined
          : item.reason === "cancelled"
            ? "stopped"
            : "failed";
    entry.filesChanged = files.size;
  }
  if (pending !== undefined)
    entries.push({
      id: PENDING_PROMPT,
      userText: pending,
      assistantText: null,
      toolCalls: 0,
      filesChanged: 0,
      ending: undefined,
    });
  return entries;
}

/**
 * The card's Nap line: what the turn did, such as "3 tool calls · 2 files changed", and how it
 * ended when that was badly. Either may be null; both null, the line is not drawn.
 */
export function turnSummary(entry: TurnEntry): {
  work: string | null;
  ending: "Failed" | "Stopped" | null;
} {
  const parts: string[] = [];
  if (entry.toolCalls > 0)
    parts.push(`${entry.toolCalls} tool ${entry.toolCalls === 1 ? "call" : "calls"}`);
  if (entry.filesChanged > 0)
    parts.push(`${entry.filesChanged} ${entry.filesChanged === 1 ? "file" : "files"} changed`);
  return {
    work: parts.length > 0 ? parts.join(" · ") : null,
    ending: entry.ending === "failed" ? "Failed" : entry.ending === "stopped" ? "Stopped" : null,
  };
}

/** Fewer than this and there is nothing to navigate. */
export const MIN_ENTRIES = 2;

/** How far apart ticks are drawn while the rail has room, and the most it may take of the pane. */
const TICK_GAP = 8;
const RAIL_LIMIT = "max(4rem, calc(100% - 14.75rem))";

/** The rail's CSS height: eight pixels a turn, until it would crowd the pane. */
export function railHeight(count: number): string {
  return `min(${Math.max(1, (count - 1) * TICK_GAP)}px, ${RAIL_LIMIT})`;
}

/** Where the `index`-th of `count` sits down the rail, as a percentage. */
export function railPercent(index: number, count: number): number {
  if (count <= 1) return 0;
  return (Math.max(0, Math.min(index, count - 1)) / (count - 1)) * 100;
}

/** The fewest pixels a tick may have to itself before turns share one. */
const PIXELS_PER_TICK = 5;

/** How many ticks fit a rail this tall: never more than turns, never fewer than two. */
export function tickCount(count: number, height: number): number {
  if (height <= 0) return count;
  return Math.min(count, Math.max(2, Math.floor(height / PIXELS_PER_TICK) + 1));
}

/** The tick the `index`-th of `count` turns is drawn in, when there are `ticks` of them. */
export function tickOf(index: number, count: number, ticks: number): number {
  if (ticks >= count) return index;
  return Math.round((index / (count - 1)) * (ticks - 1));
}

/** The turn nearest a pointer on the rail, or null when there is no rail to point at. */
export function entryAtPointer({
  count,
  railTop,
  railHeight: height,
  pointerY,
}: {
  count: number;
  railTop: number;
  railHeight: number;
  pointerY: number;
}): number | null {
  if (count <= 0 || height <= 0) return null;
  if (count === 1) return 0;
  const along = Math.max(0, Math.min(1, (pointerY - railTop) / height));
  return Math.max(0, Math.min(count - 1, Math.round(along * (count - 1))));
}

/** The horizontal scale of a tick by how far it is from the hovered one: a small fisheye. */
export function tickScale(distance: number | null): number {
  if (distance === 0) return 1;
  if (distance === 1) return 0.667;
  if (distance === 2) return 0.417;
  return 0.333;
}

/** With this much room left of the conversation the rail is drawn all the time. */
const PERSISTENT_GUTTER = 48;

export function persistent(gutter: number): boolean {
  return gutter >= PERSISTENT_GUTTER;
}

/**
 * The invisible strip that wakes a hidden rail, and where the rail sits. With almost no gutter it
 * hugs the pane's edge; with a little more it sits 32px in, beside the conversation.
 */
export function hitStrip(gutter: number): { left: number; width: number } {
  const room = Number.isFinite(gutter) ? Math.max(0, Math.floor(gutter)) : 0;
  return room < 46
    ? { left: 0, width: Math.min(8, room) }
    : { left: 32, width: Math.min(40, room - 32) };
}

/** Whether the strip is wide enough for its Previous and Next buttons to take a click. */
export function chevronsInteractive(width: number): boolean {
  return width >= 14;
}

/** A prompt bubble as measured, in the scroller's own coordinates. */
export type PromptBox = { top: number; bottom: number };

/** How far below the top edge a prompt has to reach before its turn counts as the current one. */
export const CURRENT_INSET = 25;

/**
 * The turn being read: the first whose prompt is on screen below a small inset at the top, or,
 * when no prompt is, the turn the view is inside — the last one that started above it.
 */
export function currentEntry(
  prompts: readonly PromptBox[],
  viewTop: number,
  viewBottom: number,
): number | null {
  const top = viewTop + CURRENT_INSET;
  let above: number | null = null;
  for (const [index, prompt] of prompts.entries()) {
    if (prompt.bottom > top) return prompt.top < viewBottom ? index : above;
    above = index;
  }
  return above;
}

/**
 * Which turns have any part on screen. A turn runs from its prompt to the next one, or to the
 * end of the conversation for the last.
 */
export function entriesInView(
  prompts: readonly PromptBox[],
  viewTop: number,
  viewBottom: number,
): boolean[] {
  return prompts.map((prompt, index) => {
    const next = prompts[index + 1];
    return prompt.top < viewBottom && (next === undefined || next.top > viewTop);
  });
}
