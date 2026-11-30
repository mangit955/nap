import { describe, expect, it } from "vitest";
import type { FileChange, TranscriptItem } from "./transcript.ts";
import {
  chevronsInteractive,
  currentEntry,
  entriesInView,
  entryAtPointer,
  hitStrip,
  PENDING_PROMPT,
  persistent,
  previewText,
  railHeight,
  railPercent,
  tickCount,
  tickOf,
  tickScale,
  turnEntries,
  turnSummary,
} from "./turn-minimap-model.ts";

let key = 0;
const user = (text: string): TranscriptItem => ({
  kind: "message",
  key: ++key,
  from: "user",
  text,
});
const agent = (text: string): TranscriptItem => ({
  kind: "message",
  key: ++key,
  from: "agent",
  text,
});
const verifier = (text: string): TranscriptItem => ({
  kind: "message",
  key: ++key,
  from: "verifier",
  text,
});
const change = (path: string): FileChange => ({
  path,
  changeType: "modified",
  diff: "",
  added: 1,
  removed: 0,
});
const step = (...paths: string[]): TranscriptItem => ({
  kind: "step",
  key: ++key,
  at: "2026-11-29T00:00:00.000Z",
  toolCallId: `call-${key}`,
  toolName: "write_file",
  input: {},
  status: "ok",
  output: "",
  streamed: "",
  files: paths.map(change),
});
const completed = (): TranscriptItem => ({
  kind: "turn-end",
  key: ++key,
  at: "2026-11-29T00:00:00.000Z",
  outcome: "completed",
  durationMs: 1,
  inputTokens: 1,
  outputTokens: 1,
  commitSha: null,
});
const failed = (reason: "cancelled" | "refusal" = "refusal"): TranscriptItem => ({
  kind: "turn-end",
  key: ++key,
  at: "2026-11-29T00:00:00.000Z",
  outcome: "failed",
  turnId: `turn-${key}`,
  reason,
  message: "it broke",
  retryMessage: undefined,
});

describe("turn entries", () => {
  it("are one per prompt the person wrote, keyed by the bubble's transcript key", () => {
    const first = user("Build a todo app");
    const second = user("Make it blue");
    const entries = turnEntries([first, agent("Done."), second, agent("Blue now.")], undefined);

    expect(entries.map((entry) => [entry.id, entry.userText, entry.assistantText])).toEqual([
      [String(first.key), "Build a todo app", "Done."],
      [String(second.key), "Make it blue", "Blue now."],
    ]);
  });

  it("take the last thing the agent said before the next prompt, through a repair", () => {
    const entries = turnEntries(
      [user("Ship it"), agent("First go."), failed(), verifier("Check failed"), agent("Fixed.")],
      undefined,
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]?.assistantText).toBe("Fixed.");
  });

  it("count the turn's tool calls and the distinct files it changed", () => {
    const entries = turnEntries(
      [
        user("Go"),
        step("a.ts"),
        step("a.ts", "b.ts"),
        { kind: "files", key: ++key, files: [change("c.ts")] },
        completed(),
        user("Again"),
      ],
      undefined,
    );

    expect(entries[0]).toMatchObject({ toolCalls: 2, filesChanged: 3, ending: undefined });
    expect(entries[1]).toMatchObject({ toolCalls: 0, filesChanged: 0 });
  });

  it("mark a turn whose last ending failed, and not one a repair then finished", () => {
    const entries = turnEntries(
      [
        user("A"),
        failed(),
        user("B"),
        failed(),
        verifier("fix"),
        completed(),
        user("C"),
        failed("cancelled"),
      ],
      undefined,
    );

    expect(entries.map((entry) => entry.ending)).toEqual(["failed", undefined, "stopped"]);
  });

  it("end with the optimistic prompt while the log does not hold it", () => {
    const entries = turnEntries([user("A")], "B");

    expect(entries.map((entry) => entry.id)).toEqual([expect.any(String), PENDING_PROMPT]);
    expect(entries[1]?.userText).toBe("B");
  });
});

describe("the hover card", () => {
  it("flattens markdown and collapses whitespace", () => {
    expect(previewText("## Plan\n\n- **Add** a `button`\n- see [docs](https://x)")).toBe(
      "Plan Add a button see docs",
    );
    expect(previewText("   ")).toBeNull();
  });

  it("flattens a link that straddles the 1500-character cut, and drops quote markers", () => {
    const link = `${"a ".repeat(745)}[details](https://example.com/a-long-address)`;
    expect(previewText(link)).toMatch(/a details$/);
    expect(previewText("> quoted\n> > nested")).toBe("quoted nested");
  });

  it("reads at most 1500 characters of a message", () => {
    expect(previewText("a".repeat(5000))).toHaveLength(1500);
  });

  it("summarises what the turn did in Nap's extra line", () => {
    const entry = { id: "1", userText: "x", assistantText: null };
    expect(turnSummary({ ...entry, toolCalls: 1, filesChanged: 1, ending: undefined })).toEqual({
      work: "1 tool call · 1 file changed",
      ending: null,
    });
    expect(turnSummary({ ...entry, toolCalls: 4, filesChanged: 0, ending: "failed" })).toEqual({
      work: "4 tool calls",
      ending: "Failed",
    });
    expect(turnSummary({ ...entry, toolCalls: 0, filesChanged: 2, ending: "stopped" })).toEqual({
      work: "2 files changed",
      ending: "Stopped",
    });
    expect(turnSummary({ ...entry, toolCalls: 0, filesChanged: 0, ending: undefined })).toEqual({
      work: null,
      ending: null,
    });
  });
});

describe("the rail's geometry", () => {
  it("is eight pixels a turn, capped by the pane", () => {
    expect(railHeight(1)).toBe("min(1px, max(4rem, calc(100% - 14.75rem)))");
    expect(railHeight(15)).toBe("min(112px, max(4rem, calc(100% - 14.75rem)))");
  });

  it("spreads turns from top to bottom", () => {
    expect([0, 1, 2, 3, 4].map((index) => railPercent(index, 5))).toEqual([0, 25, 50, 75, 100]);
    expect(railPercent(0, 1)).toBe(0);
  });

  it("caps ticks at one per five pixels, never fewer than two", () => {
    expect(tickCount(15, 112)).toBe(15);
    expect(tickCount(100, 64)).toBe(13);
    expect(tickCount(100, 1)).toBe(2);
    expect(tickCount(7, 0)).toBe(7);
  });

  it("buckets turns into the ticks there are, ends kept at the ends", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map((index) => tickOf(index, 9, 3))).toEqual([
      0, 0, 1, 1, 1, 1, 2, 2, 2,
    ]);
    expect(tickOf(4, 5, 5)).toBe(4);
  });

  it("finds the turn nearest the pointer, clamped to the rail", () => {
    const rail = { count: 5, railTop: 100, railHeight: 40 };
    expect(entryAtPointer({ ...rail, pointerY: 100 })).toBe(0);
    expect(entryAtPointer({ ...rail, pointerY: 121 })).toBe(2);
    expect(entryAtPointer({ ...rail, pointerY: 500 })).toBe(4);
    expect(entryAtPointer({ ...rail, pointerY: 0 })).toBe(0);
    expect(entryAtPointer({ ...rail, railHeight: 0, pointerY: 0 })).toBeNull();
  });

  it("shrinks ticks by their distance from the hovered one", () => {
    expect([0, 1, 2, 3, 9, null].map(tickScale)).toEqual([1, 0.667, 0.417, 0.333, 0.333, 0.333]);
  });
});

describe("when the rail shows", () => {
  it("stays drawn with a gutter of 48px or more", () => {
    expect(persistent(47)).toBe(false);
    expect(persistent(48)).toBe(true);
  });

  it("wakes from a strip at the edge when the gutter is narrow, and beside the lane when not", () => {
    expect(hitStrip(0)).toEqual({ left: 0, width: 0 });
    expect(hitStrip(5.7)).toEqual({ left: 0, width: 5 });
    expect(hitStrip(45)).toEqual({ left: 0, width: 8 });
    expect(hitStrip(46)).toEqual({ left: 32, width: 14 });
    expect(hitStrip(300)).toEqual({ left: 32, width: 40 });
    expect(hitStrip(Number.NaN)).toEqual({ left: 0, width: 0 });
  });

  it("lets the chevrons take clicks only from a 14px strip", () => {
    expect(chevronsInteractive(13)).toBe(false);
    expect(chevronsInteractive(14)).toBe(true);
  });
});

describe("the turn being read", () => {
  // Prompts 40px tall, at 0, 500, 1000 and 1500.
  const prompts = [0, 500, 1000, 1500].map((top) => ({ top, bottom: top + 40 }));

  it("is the first prompt on screen below the inset", () => {
    expect(currentEntry(prompts, 0, 600)).toBe(0);
    expect(currentEntry(prompts, 480, 1080)).toBe(1);
  });

  it("is the turn above when its prompt has scrolled under the inset", () => {
    // The second prompt's bottom (540) is above 520 + 25.
    expect(currentEntry(prompts, 520, 1120)).toBe(2);
    expect(currentEntry(prompts, 600, 900)).toBe(1);
  });

  it("is the last turn past every prompt, and none above the first", () => {
    expect(currentEntry(prompts, 1700, 2000)).toBe(3);
    expect(currentEntry([{ top: 900, bottom: 940 }], 0, 600)).toBeNull();
  });
});

describe("turns in view", () => {
  const prompts = [0, 500, 1000].map((top) => ({ top, bottom: top + 40 }));

  it("are those with any part between their prompt and the next on screen", () => {
    expect(entriesInView(prompts, 0, 400)).toEqual([true, false, false]);
    expect(entriesInView(prompts, 450, 1050)).toEqual([true, true, true]);
    expect(entriesInView(prompts, 2000, 2600)).toEqual([false, false, true]);
  });
});
