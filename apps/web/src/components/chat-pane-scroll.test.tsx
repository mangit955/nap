import type { StoredEvent } from "@nap/shared/ports/event-store";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputerRecoveryNotice } from "../computer/computer-recovery-notice.tsx";
import { ComposerDraftStore } from "../projects/composer-draft.ts";
import { ChatPane } from "./chat-pane.tsx";

const message: StoredEvent = {
  type: "agent.message",
  sessionId: "0b7f8f1e-3c2a-4d5b-9e6f-1a2b3c4d5e6f",
  turnId: "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
  seq: 1,
  createdAt: "2026-08-09T12:00:00.000Z",
  payload: { text: "A response to read while drafting." },
};

function show(props: Partial<Parameters<typeof ChatPane>[0]> = {}) {
  const view = render(<ChatPane events={[message]} {...props} />);
  const timeline = screen.getByRole("region", { name: "Conversation" });
  if (!(timeline instanceof HTMLElement)) throw new Error("Missing timeline");
  Object.defineProperties(timeline, {
    scrollHeight: { configurable: true, value: 1800 },
    clientHeight: { configurable: true, value: 600 },
    scrollTop: { configurable: true, writable: true, value: 1200 },
  });
  return { ...view, timeline, composer: screen.getByRole("group", { name: "Message composer" }) };
}

beforeEach(() => {
  const original = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...original(query),
    matches: query === "(min-width: 768px)",
  }));
});
afterEach(() => vi.restoreAllMocks());

describe("the resting composer", () => {
  it("collapses after a deliberate wheel gesture, preserves the same draft and reading offset, and expands at the end", () => {
    const { timeline, composer } = show();
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    fireEvent.wheel(timeline, { deltaY: -12 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    fireEvent.wheel(timeline, { deltaY: -12 });
    expect(composer).toHaveAttribute("data-resting", "true");
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(input);
    expect(input).toHaveValue("Keep this draft");
    expect(timeline.scrollTop).toBe(1200);
    timeline.scrollTop = 800;
    fireEvent.scroll(timeline);
    expect(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Scroll to end" }));
    expect(timeline.scrollTop).toBe(1200);
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("does not collapse for streaming scroll changes or a short transcript", () => {
    const { timeline, composer, rerender } = show();
    timeline.scrollTop = 900;
    fireEvent.scroll(timeline);
    rerender(<ChatPane events={[message, { ...message, seq: 2 }]} />);
    expect(composer).not.toHaveAttribute("data-resting", "true");
    Object.defineProperty(timeline, "scrollHeight", { value: 600 });
    timeline.scrollTop = 0;
    fireEvent.wheel(timeline, { deltaY: -90 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("ignores zoom and a nested scrolling surface", () => {
    const { timeline, composer } = show();
    fireEvent.wheel(timeline, { deltaY: -80, ctrlKey: true });
    const output = document.createElement("div");
    output.style.overflowY = "auto";
    Object.defineProperties(output, {
      scrollHeight: { value: 500 },
      clientHeight: { value: 100 },
      scrollTop: { value: 100 },
    });
    timeline.append(output);
    fireEvent.wheel(output, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("expands for editing and suppresses the tail of the current gesture", () => {
    vi.useFakeTimers();
    try {
      const { timeline, composer } = show();
      fireEvent.wheel(timeline, { deltaY: -80 });
      expect(composer).toHaveAttribute("data-resting", "true");
      fireEvent.pointerDown(screen.getByRole("textbox", { name: "Message" }));
      expect(composer).not.toHaveAttribute("data-resting", "true");
      fireEvent.wheel(timeline, { deltaY: -80 });
      expect(composer).not.toHaveAttribute("data-resting", "true");
      act(() => vi.advanceTimersByTime(121));
      fireEvent.wheel(timeline, { deltaY: -80 });
      expect(composer).toHaveAttribute("data-resting", "true");
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
        target: { value: "Draft" },
      });
      expect(composer).not.toHaveAttribute("data-resting", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { error: "Could not send. Try again." },
    { pending: "Queued request", pendingAfterCompaction: true },
  ])("keeps actionable composer details expanded: %j", (props) => {
    const { timeline, composer } = show(props);
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("keeps multiline drafts and open menus expanded", () => {
    const { timeline, composer } = show();
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "One\nTwo" } });
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("retains the same context trigger and Stop button while resting", () => {
    const onCancel = vi.fn();
    const { timeline, composer } = show({ running: true, onCancel });
    const context = screen.getByLabelText(/^Context,/);
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).toHaveAttribute("data-resting", "true");
    expect(screen.getByLabelText(/^Context,/)).toBe(context);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it.each(["PageUp", "Home", "PageDown", "End"])(
    "collapses for timeline %s but never takes editing keys",
    (key) => {
      const { timeline, composer } = show();
      timeline.scrollTop = 600;
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key });
      expect(composer).not.toHaveAttribute("data-resting", "true");
      fireEvent.keyDown(timeline, { key });
      expect(composer).toHaveAttribute("data-resting", "true");
      timeline.scrollTop = 1200;
      fireEvent.scroll(timeline);
      expect(composer).not.toHaveAttribute("data-resting", "true");
    },
  );

  it("does not refocus or expand after a turn finishes while reading", () => {
    const { timeline, composer, rerender } = show({ running: true });
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).toHaveAttribute("data-resting", "true");
    rerender(<ChatPane events={[message]} running={false} />);
    expect(composer).toHaveAttribute("data-resting", "true");
    expect(screen.getByRole("textbox", { name: "Message" })).not.toHaveFocus();
  });

  it("keeps a context popup in place while resting and blocks collapse while it is open", () => {
    const { timeline, composer } = show();
    const context = screen.getByLabelText(/^Context,/);
    const details = context.closest("details");
    if (!(details instanceof HTMLDetailsElement)) throw new Error("Missing context disclosure");
    details.open = true;
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    details.open = false;
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).toHaveAttribute("data-resting", "true");
    fireEvent.click(context);
    expect(details.open).toBe(true);
    expect(composer).toHaveAttribute("data-resting", "true");
  });

  it("keeps mobile layouts expanded", () => {
    vi.mocked(window.matchMedia).mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    const { timeline, composer } = show();
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
  });

  it("retains the two-action Add menu while resting and expands repository details", () => {
    const { timeline, composer } = show({ model: "openai/gpt-5.6-luna" });
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: "Keep the workspace draft" } });
    const add = screen.getByRole("button", { name: "Add to prompt" });
    const context = screen.getByLabelText(/^Context,/);
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).toHaveAttribute("data-resting", "true");
    expect(screen.getByRole("button", { name: "Add to prompt" })).toBe(add);
    expect(screen.getByLabelText(/^Context,/)).toBe(context);
    fireEvent.click(add);
    // The closed menu stays mounted, and its items are found by role either way.
    expect(add).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    expect(screen.getByRole("menuitem", { name: "Upload media" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Repositories" }));
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(composer).not.toHaveAttribute("data-resting", "true");
    expect(screen.getByText("This session keeps its current codebase.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Start new session from GitHub" })).toHaveAttribute(
      "href",
      "/dashboard?repositories=1",
    );
    expect(input).toHaveValue("Keep the workspace draft");
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    fireEvent.click(screen.getByRole("button", { name: "Close repository details" }));
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).toHaveAttribute("data-resting", "true");
  });

  it("does not collapse while the Add menu is open", () => {
    const { timeline, composer } = show();
    fireEvent.click(screen.getByRole("button", { name: "Add to prompt" }));
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    expect(screen.getByRole("button", { name: "Add to prompt" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByRole("menu")).not.toHaveAttribute("inert");
  });

  it("keeps draft storage failures visible and expanded while reading history", async () => {
    vi.spyOn(ComposerDraftStore.prototype, "load").mockRejectedValue(new Error("Storage blocked"));
    vi.spyOn(ComposerDraftStore.prototype, "save").mockResolvedValue();
    const { timeline, composer } = show({
      draftIdentity: { ownerId: crypto.randomUUID(), projectId: crypto.randomUUID() },
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not restore the draft. Browser storage is unavailable.");
    fireEvent.wheel(timeline, { deltaY: -80 });
    expect(composer).not.toHaveAttribute("data-resting", "true");
    expect(alert).toBeVisible();
  });
});

/**
 * The pause notice updates on its own schedule, after the transcript has stopped moving: a paused
 * project writes no events. Laid out in jsdom by hand, with the notice adding 200px to the end.
 */
describe("a computer notice appearing at the end of the transcript", () => {
  async function paused(readerAt: (bottom: number) => number) {
    let answer: (response: Response) => void = () => {};
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const pane = (events: StoredEvent[]) => (
      <ChatPane
        events={events}
        computerNotice={(onChange) => (
          <ComputerRecoveryNotice sessionId="s" fetch={fetcher} onChange={onChange} />
        )}
      />
    );
    const view = render(pane([message]));
    const timeline = screen.getByRole("region", { name: "Conversation" });
    let top = 0;
    Object.defineProperties(timeline, {
      scrollHeight: {
        configurable: true,
        get: () =>
          1800 + (timeline.querySelector('[aria-label="Computer paused"]') === null ? 0 : 200),
      },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (next: number) => {
          top = next;
        },
      },
    });
    // One more event, so the box has been measured once at its real size before the pause.
    view.rerender(pane([message, { ...message, seq: 2 }]));
    expect(top).toBe(1200);
    top = readerAt(1200);
    await act(async () => answer(new Response(JSON.stringify({ stuck: true, abandonableAt: 0 }))));
    await screen.findByRole("region", { name: "Computer paused" });
    return () => top;
  }

  it("keeps a reader who was at the bottom there, so the notice is not left under the composer", async () => {
    const top = await paused((bottom) => bottom);
    expect(top()).toBe(1400);
  });

  it("leaves a reader who had scrolled up where they were", async () => {
    const top = await paused(() => 400);
    expect(top()).toBe(400);
  });
});

/**
 * Sending puts the message at the top of the view, and the reply fills in below it.
 *
 * jsdom lays nothing out, so the layout is stated: each prompt bubble sits at an offset in the
 * scroller, the content ends at `end`, and the box is as tall as that plus whatever end space the
 * pane asks for. The decision itself is pinned in `transcript-scroll.test.ts`; this pins that the
 * pane feeds it — finds its bubbles, reads a send, sizes the end space.
 */
describe("a message sent from this tab", () => {
  const event = (type: string, payload: unknown, seq: number, turnId = message.turnId) =>
    ({ ...message, type, payload, seq, turnId }) as StoredEvent;
  const NEXT = "8d2e3f4a-5b6c-4d7e-9f80-1a2b3c4d5e61";
  const earlier = [
    event("user.message", { text: "Build a notes app" }, 1),
    event("agent.message", { text: "Built it." }, 2),
  ];
  const settled = [...earlier, event("system.notice", { level: "info", text: "Saved." }, 3)];

  function laidOut(before: StoredEvent[] = settled) {
    const view = render(<ChatPane events={before.slice(0, -1)} />);
    const timeline = screen.getByRole("region", { name: "Conversation" });
    const layout = { prompts: [400, 1700], end: 1800 };
    let top = 0;
    const spacer = () => timeline.lastElementChild as HTMLElement;
    const padding = () => Number.parseFloat(getComputedStyle(timeline).paddingBottom) || 0;
    const space = () => Number.parseFloat(spacer().style.height) || 0;
    Object.defineProperties(timeline, {
      scrollHeight: { configurable: true, get: () => Math.max(600, layout.end + space()) },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (next: number) => {
          top = next;
        },
      },
    });
    const at = (offset: number) => ({ top: offset - top }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      // The box itself stays put on the page; what is inside it moves as it scrolls.
      if (this === timeline) return { top: 0 } as DOMRect;
      if (this === spacer()) return at(layout.end - padding());
      const prompts = [...timeline.querySelectorAll("[data-turn-prompt]")];
      return at(layout.prompts[prompts.indexOf(this)] ?? 0);
    });
    // One more event, so the box has been measured once at its laid-out size.
    view.rerender(<ChatPane events={before} />);
    return { ...view, layout, top: () => top, scrollTo: (next: number) => (top = next), space };
  }

  it("puts the message at the top of the view, with end space under it", () => {
    const { rerender, layout, top, space } = laidOut();
    expect(top()).toBe(1200);

    rerender(<ChatPane events={settled} pending="Add dark mode" running />);

    expect(top()).toBe(1700 - 24);
    expect(space()).toBe(1700 - 24 + 600 - 1800);

    // Measured from where the content ends, not from a box height that already holds the space.
    layout.end = 2000;
    const logged = event("user.message", { text: "Add dark mode" }, 4, NEXT);
    rerender(<ChatPane events={[...settled, logged]} running />);
    expect(space()).toBe(1700 - 24 + 600 - 2000);
    expect(top()).toBe(1700 - 24);
  });

  it("holds on while the previous turn's work is still the newest in the log", () => {
    // Until the log has the new prompt, the work it finds is the turn before's.
    const call = { toolCallId: "c0", toolName: "read_file", input: { path: "notes.tsx" } };
    const worked = [
      event("user.message", { text: "Build a notes app" }, 1),
      event("tool.call", call, 2),
      event("agent.message", { text: "Built it." }, 3),
      event("system.notice", { level: "info", text: "Saved." }, 4),
    ];
    const { rerender, layout, top } = laidOut(worked);
    rerender(<ChatPane events={worked} pending="Add dark mode" running />);
    layout.end = 2600;
    rerender(
      <ChatPane
        events={[...worked, event("turn.started", { source: "user" }, 5, NEXT)]}
        pending="Add dark mode"
        running
      />,
    );

    expect(top()).toBe(1700 - 24);
  });

  it("brings a message sent into the running turn into view", () => {
    const { rerender, layout, top } = laidOut();
    rerender(<ChatPane events={settled} pending="Add dark mode" running />);
    const sent = [...settled, event("user.message", { text: "Add dark mode" }, 4, NEXT)];
    layout.end = 3000;
    rerender(<ChatPane events={sent} running />);
    expect(top()).toBe(1700 - 24);

    layout.end = 3100;
    rerender(<ChatPane events={sent} pendingSteer="Use the system setting" running />);

    expect(top()).toBe(3100 - 600);
  });

  it("keeps it there while the reply streams in, and lets the reader scroll away", () => {
    const { rerender, layout, top, scrollTo } = laidOut();
    rerender(<ChatPane events={settled} pending="Add dark mode" running />);
    const sent = [...settled, event("user.message", { text: "Add dark mode" }, 4, NEXT)];

    layout.end = 2600;
    rerender(<ChatPane events={sent} running />);
    layout.end = 3200;
    rerender(
      <ChatPane events={[...sent, event("agent.message", { text: "Sure." }, 5, NEXT)]} running />,
    );
    expect(top()).toBe(1700 - 24);

    scrollTo(900);
    layout.end = 3400;
    rerender(
      <ChatPane
        events={[
          ...sent,
          event("agent.message", { text: "Sure." }, 5, NEXT),
          event("agent.message", { text: " Starting." }, 6, NEXT),
        ]}
        running
      />,
    );
    expect(top()).toBe(900);
  });

  it("follows the end once the reply starts working", () => {
    const { rerender, layout, top } = laidOut();
    rerender(<ChatPane events={settled} pending="Add dark mode" running />);
    const sent = [...settled, event("user.message", { text: "Add dark mode" }, 4, NEXT)];
    layout.end = 3000;
    rerender(<ChatPane events={sent} running />);
    expect(top()).toBe(1700 - 24);

    layout.end = 3100;
    const call = { toolCallId: "c1", toolName: "read_file", input: { path: "app.tsx" } };
    rerender(<ChatPane events={[...sent, event("tool.call", call, 5, NEXT)]} running />);

    expect(top()).toBe(3100 - 600);
  });
});

describe("the turn minimap", () => {
  const prompt = (seq: number, text: string): StoredEvent => ({
    ...message,
    type: "user.message",
    seq,
    payload: { text },
  });

  it("finds each logged prompt by its key and jumps the conversation there", () => {
    const events = [
      prompt(1, "First"),
      { ...message, seq: 2 },
      prompt(3, "Second"),
      prompt(4, "Third"),
    ];
    const { timeline } = show({ events });
    const bubble = screen.getByText("Second").closest("[data-turn-prompt]");
    if (!(bubble instanceof HTMLElement)) throw new Error("Missing prompt bubble");
    bubble.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: 700 - timeline.scrollTop, height: 40 });
    const scrollTo = vi.fn();
    timeline.scrollTo = scrollTo as typeof timeline.scrollTo;

    const strip = screen.getByRole("button", { name: /^Jump to message/ });
    strip.getBoundingClientRect = () => DOMRect.fromRect({ y: 0, height: 100 });
    fireEvent.click(strip, { detail: 1, clientY: 50 });

    expect(scrollTo).toHaveBeenCalledWith({ top: 700 - 24, behavior: "smooth" });
  });

  it("measures its gutter from the transcript's lane", () => {
    const events = [prompt(1, "First"), prompt(2, "Second")];
    const { timeline, rerender } = show({ events });
    Object.defineProperty(timeline, "clientWidth", { configurable: true, value: 1200 });
    // A pane wide enough to draw the rail always, whose lane has been pushed to 40px in.
    const lane = screen.getByRole("log", { name: "Transcript" });
    lane.getBoundingClientRect = () => DOMRect.fromRect({ x: 40, width: 736, height: 100 });

    // Measured again on the next change of content.
    rerender(<ChatPane events={[...events, { ...message, seq: 3 }]} />);

    expect(screen.getByTestId("turn-minimap")).toHaveAttribute("data-persistent-gutter", "false");
  });
});
