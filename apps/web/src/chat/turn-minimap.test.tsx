import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "./transcript.ts";
import { TurnMinimap } from "./turn-minimap.tsx";

/**
 * The minimap against a conversation laid out by hand.
 *
 * jsdom lays nothing out, so the scroller here is a real element whose sizes are pinned, and each
 * prompt bubble reports where it would be: `PROMPT_GAP` apart, `PROMPT_HEIGHT` tall, moved up by
 * the scroller's offset the way a browser's `getBoundingClientRect` moves them. The rail's own box
 * is pinned the same way, so a pointer at a height picks the turn a browser would.
 */

const PROMPT_GAP = 500;
const PROMPT_HEIGHT = 40;
const VIEW = 600;
const RAIL = { top: 100, height: 160 };

let key = 0;
function conversation(turns: number, extra: (turn: number) => TranscriptItem[] = () => []) {
  const items: TranscriptItem[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    items.push({ kind: "message", key: ++key, from: "user", text: `Prompt ${turn}` });
    items.push({ kind: "message", key: ++key, from: "agent", text: `**Reply** ${turn}` });
    items.push(...extra(turn));
  }
  return items;
}

let railHeightPx = 0;
/** How far down every prompt after the first has moved, as a fold opening above them would. */
let shift = 0;

function layOut(items: readonly TranscriptItem[], width = 1200, laneLeft?: number) {
  const box = document.createElement("section");
  document.body.append(box);
  if (laneLeft !== undefined) {
    const lane = document.createElement("div");
    lane.dataset.chatLane = "";
    lane.getBoundingClientRect = () => DOMRect.fromRect({ x: laneLeft, width: 736, height: 10 });
    box.append(lane);
  }
  let index = 0;
  for (const item of items) {
    if (item.kind !== "message" || item.from !== "user") continue;
    const bubble = document.createElement("div");
    bubble.dataset.turnPrompt = String(item.key);
    const top = index * PROMPT_GAP;
    const moves = index > 0;
    bubble.getBoundingClientRect = () =>
      DOMRect.fromRect({
        x: 0,
        y: top + (moves ? shift : 0) - box.scrollTop,
        width: 100,
        height: PROMPT_HEIGHT,
      });
    box.append(bubble);
    index += 1;
  }
  Object.defineProperties(box, {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: VIEW },
    scrollHeight: { configurable: true, value: index * PROMPT_GAP + VIEW },
    scrollTop: { configurable: true, writable: true, value: 0 },
  });
  box.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width, height: VIEW });
  box.scrollBy = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === "object") box.scrollTop += options.top ?? 0;
  }) as typeof box.scrollBy;
  return box;
}

function show(
  items: readonly TranscriptItem[],
  {
    width = 1200,
    pending = undefined as string | undefined,
    laneLeft = undefined as number | undefined,
  } = {},
) {
  const box = layOut(items, width, laneLeft);
  const scroller = createRef<HTMLElement>() as RefObject<HTMLElement | null>;
  scroller.current = box;
  const onJump = vi.fn();
  const view = render(
    <TurnMinimap items={items} pending={pending} scroller={scroller} signal={0} onJump={onJump} />,
  );
  return { ...view, box, onJump };
}

async function scrollTo(box: HTMLElement, top: number) {
  box.scrollTop = top;
  fireEvent.scroll(box);
  await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
}

const rail = () => screen.getByTestId("turn-minimap-rail");
const strip = () => screen.getByRole("button", { name: /^Jump to message/ });
const ticks = () => Array.from(document.querySelectorAll<HTMLElement>("[data-turn-tick]"));
/** A pointer over the rail at the `index`-th of `count` turns. */
const at = (index: number, count: number) => RAIL.top + (index / (count - 1)) * RAIL.height;

/**
 * Every `ResizeObserver` the minimap starts, with what it watches, so a test can report a change
 * of size to the observers of one element — as a browser does — and to no others.
 */
let resized: { callback: (entries: ResizeObserverEntry[]) => void; watched: Set<Element> }[] = [];

/** An element changed size: wakes the observers watching it, live ones only. */
function resize(element: Element) {
  for (const { callback, watched } of resized) if (watched.has(element)) callback([]);
}

beforeEach(() => {
  railHeightPx = 0;
  shift = 0;
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly watched = new Set<Element>();
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        resized.push({ callback, watched: this.watched });
      }
      observe(element: Element) {
        this.watched.add(element);
      }
      unobserve(element: Element) {
        this.watched.delete(element);
      }
      disconnect() {
        this.watched.clear();
      }
    },
  );
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this instanceof HTMLElement && this.dataset.testid === "turn-minimap-rail")
      return DOMRect.fromRect({ x: 0, y: RAIL.top, width: 40, height: railHeightPx });
    if (this instanceof HTMLButtonElement && this.getAttribute("aria-label")?.startsWith("Jump"))
      return DOMRect.fromRect({ x: 0, y: RAIL.top, width: 40, height: RAIL.height });
    return original.call(this);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("the turn minimap", () => {
  it("is not drawn for a conversation of one turn", () => {
    show(conversation(1));
    expect(screen.queryByTestId("turn-minimap")).toBeNull();
  });

  it("draws one tick per prompt, the optimistic one included", () => {
    show(conversation(3), { pending: "Prompt 3" });
    expect(ticks()).toHaveLength(4);
  });

  it("puts several turns on one tick when the rail is too short for them all", () => {
    railHeightPx = 20;
    show(conversation(15));
    // Twenty pixels hold one tick per five, plus one.
    expect(ticks()).toHaveLength(5);
    expect(ticks().map((tick) => tick.style.top)).toEqual(["0%", "25%", "50%", "75%", "100%"]);
  });

  it("previews a hovered turn: the prompt, the reply flattened, and what the turn did", () => {
    const items = conversation(3, (turn) =>
      turn === 1
        ? [
            {
              kind: "step",
              key: ++key,
              at: "2026-11-29T00:00:00.000Z",
              toolCallId: `call-${key}`,
              toolName: "run_command",
              input: {},
              status: "failed",
              output: "",
              streamed: "",
              files: [{ path: "app.ts", changeType: "modified", diff: "", added: 1, removed: 0 }],
            },
            {
              kind: "turn-end",
              key: ++key,
              at: "2026-11-29T00:00:00.000Z",
              outcome: "failed",
              turnId: "turn",
              reason: "refusal",
              message: "no",
              retryMessage: undefined,
            },
          ]
        : [],
    );
    show(items);

    fireEvent.mouseMove(strip(), { clientY: at(1, 3), buttons: 0 });

    const card = screen.getByTestId("turn-minimap-card");
    expect(card).toHaveTextContent("Prompt 1");
    expect(card).toHaveTextContent("Reply 1");
    expect(card).not.toHaveTextContent("**");
    expect(card).toHaveTextContent("1 tool call · 1 file changed·Failed");
    expect(card.style.top).toBe("50%");
    expect(strip()).toHaveAccessibleName("Jump to message: Prompt 1");

    fireEvent.mouseLeave(strip());
    expect(screen.queryByTestId("turn-minimap-card")).toBeNull();
  });

  it("widens the hovered tick and narrows its neighbours by distance", () => {
    show(conversation(5));
    fireEvent.mouseMove(strip(), { clientY: at(1, 5), buttons: 0 });
    expect(ticks().map((tick) => tick.style.scale)).toEqual([
      "0.667 1",
      "1 1",
      "0.667 1",
      "0.417 1",
      "0.333 1",
    ]);
  });

  it("jumps to a clicked turn, leaving room above its prompt", () => {
    const { onJump } = show(conversation(4));
    fireEvent.click(strip(), { detail: 1, clientY: at(2, 4) });
    expect(onJump).toHaveBeenCalledWith(2 * PROMPT_GAP - 24, true);
  });

  it("jumps without smooth scrolling for a reader who asked for less motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }) as MediaQueryList,
    );
    const { onJump } = show(conversation(4));
    fireEvent.click(strip(), { detail: 1, clientY: at(3, 4) });
    expect(onJump).toHaveBeenCalledWith(3 * PROMPT_GAP - 24, false);
  });

  it("is driven by keyboard: arrows move the preview, Enter jumps", () => {
    const { onJump } = show(conversation(4));
    fireEvent.focus(strip());
    expect(screen.getByTestId("turn-minimap-card")).toHaveTextContent("Prompt 0");
    fireEvent.keyDown(strip(), { key: "ArrowDown" });
    fireEvent.keyDown(strip(), { key: "ArrowDown" });
    expect(screen.getByTestId("turn-minimap-card")).toHaveTextContent("Prompt 2");
    fireEvent.keyDown(strip(), { key: "End" });
    expect(screen.getByTestId("turn-minimap-card")).toHaveTextContent("Prompt 3");
    fireEvent.keyDown(strip(), { key: "Home" });
    fireEvent.keyDown(strip(), { key: "Enter" });
    expect(onJump).toHaveBeenCalledWith(-24, true);
  });

  it("lights the ticks of the turns on screen as the conversation scrolls", async () => {
    const { box } = show(conversation(5));
    expect(ticks().map((tick) => tick.dataset.inView)).toEqual([
      "true",
      "true",
      "false",
      "false",
      "false",
    ]);

    await scrollTo(box, 1600);
    expect(ticks().map((tick) => tick.dataset.inView)).toEqual([
      "false",
      "false",
      "false",
      "true",
      "true",
    ]);
  });

  it("steps through turns from the one being read, with no Next at the end", async () => {
    const { box, onJump } = show(conversation(4));
    const previous = () => screen.getByRole("button", { name: "Previous turn" });
    const next = () => screen.getByRole("button", { name: "Next turn" });
    expect(previous()).toBeDisabled();

    await scrollTo(box, 990);
    fireEvent.click(next());
    expect(onJump).toHaveBeenLastCalledWith(3 * PROMPT_GAP - 24, true);
    fireEvent.click(previous());
    expect(onJump).toHaveBeenLastCalledWith(PROMPT_GAP - 24, true);

    await scrollTo(box, box.scrollHeight - VIEW);
    expect(next()).toBeDisabled();
  });

  it("stays drawn beside a wide conversation and hides by a narrow one", () => {
    // 46rem is 736px: a 900px pane leaves 82px either side, a 780px one 22px.
    const wide = show(conversation(3), { width: 900 });
    expect(screen.getByTestId("turn-minimap")).toHaveAttribute("data-persistent-gutter", "true");
    expect(rail().style.left).toBe("32px");
    expect(rail().style.width).toBe("40px");
    wide.unmount();

    show(conversation(3), { width: 780 });
    expect(screen.getByTestId("turn-minimap")).toHaveAttribute("data-persistent-gutter", "false");
    expect(rail().style.left).toBe("0px");
    expect(rail().style.width).toBe("8px");
  });

  it("is not drawn on a touch screen at all", () => {
    show(conversation(3));
    expect(screen.getByTestId("turn-minimap").className).toMatch(
      /(^| )hidden( |$).*\[@media\(pointer:fine\)\]:block/,
    );
  });

  it("hands a wheel over the rail to the conversation", () => {
    const { box } = show(conversation(3));
    const seen = vi.fn();
    box.addEventListener("wheel", seen);

    fireEvent.wheel(strip(), { deltaY: 120, deltaMode: 0 });

    expect(seen).toHaveBeenCalledOnce();
    expect(box.scrollBy).toHaveBeenCalledWith({ top: 120 });
  });

  it("leaves a wheel the conversation cancelled alone", () => {
    const { box } = show(conversation(3));
    box.addEventListener("wheel", (event) => event.preventDefault());
    fireEvent.wheel(strip(), { deltaY: 120, deltaMode: 0 });
    expect(box.scrollBy).not.toHaveBeenCalled();
  });

  it("stays out of a text selection dragged across it", () => {
    show(conversation(3));
    fireEvent.mouseMove(rail(), { buttons: 1 });
    expect(rail()).toHaveClass("pointer-events-none");
    fireEvent.mouseMove(strip(), { clientY: at(1, 3), buttons: 1 });
    expect(screen.queryByTestId("turn-minimap-card")).toBeNull();

    fireEvent.mouseUp(window, { buttons: 0 });
    expect(rail()).toHaveClass("pointer-events-auto");
  });

  it("never takes focus from the conversation on a press", () => {
    show(conversation(3));
    expect(fireEvent.mouseDown(strip())).toBe(false);
  });

  it("measures again when a fold opening moves the prompts, with no scroll", async () => {
    const { box } = show(conversation(5));
    expect(ticks().map((tick) => tick.dataset.inView)).toEqual([
      "true",
      "true",
      "false",
      "false",
      "false",
    ]);

    // A fold under the first prompt opens and pushes every later one a view further down. What
    // changes size is the content inside the box, not the box.
    shift = 700;
    const content = box.firstElementChild;
    if (content === null) throw new Error("Missing content");
    act(() => resize(content));
    await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));

    expect(ticks().map((tick) => tick.dataset.inView)).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
    ]);
  });

  it("measures the gutter from the lane, which need not be centred in the pane", () => {
    // A wide pane whose lane sits 40px in, as with the thread details drawn beside it.
    show(conversation(3), { width: 1200, laneLeft: 40 });
    expect(screen.getByTestId("turn-minimap")).toHaveAttribute("data-persistent-gutter", "false");
    expect(rail().style.left).toBe("0px");
    expect(rail().style.width).toBe("8px");
  });

  it("jumps to the turn it is named for when clicked with no pointer, as a screen reader does", async () => {
    const { box, onJump } = show(conversation(4));
    await scrollTo(box, 990);
    expect(strip()).toHaveAccessibleName("Jump to message: Prompt 2");

    fireEvent.click(strip(), { detail: 0, clientY: 0 });

    expect(onJump).toHaveBeenCalledWith(2 * PROMPT_GAP - 24, true);
  });

  it("keeps the chevrons out of the tab order when the strip is too narrow to click them", () => {
    const narrow = show(conversation(3), { width: 780 });
    expect(screen.getByRole("button", { name: "Next turn" })).toHaveAttribute("tabindex", "-1");
    narrow.unmount();

    show(conversation(3), { width: 900 });
    expect(screen.getByRole("button", { name: "Next turn" })).not.toHaveAttribute("tabindex");
  });

  it("eases a mouse wheel's notch over the conversation, and stops where a press finds it", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++id, callback);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => frames.delete(frame));
    const runFrame = (time: number) => {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(time);
    };
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { box } = show(conversation(3));

    // Three lines of a mouse wheel: 48px, glided over 150ms rather than jumped.
    fireEvent.wheel(strip(), { deltaY: 3, deltaMode: 1 });
    expect(box.scrollBy).not.toHaveBeenCalled();
    runFrame(75);
    const halfway = box.scrollTop;
    expect(halfway).toBeGreaterThan(24);
    expect(halfway).toBeLessThan(48);

    fireEvent.pointerDown(window);
    runFrame(150);
    expect(box.scrollTop).toBe(halfway);
  });

  it("still jumps on Enter once the pointer has left a focused rail, to the turn it is named for", async () => {
    const { box, onJump } = show(conversation(4));
    await scrollTo(box, 990);
    fireEvent.focus(strip());
    fireEvent.mouseLeave(strip());
    expect(strip()).toHaveAccessibleName("Jump to message: Prompt 2");

    fireEvent.keyDown(strip(), { key: "Enter" });

    expect(onJump).toHaveBeenCalledWith(2 * PROMPT_GAP - 24, true);
  });
});
