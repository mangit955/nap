"use client";

/**
 * Scrolling the conversation: following a running turn, and holding a just-sent message at the top.
 *
 * What to do is decided in `transcript-scroll.ts`, which reads numbers and says where the box goes.
 * This half takes those numbers off the DOM and applies the answer.
 *
 * A layout effect rather than an ordinary one: it runs between React's commit and the browser's
 * paint, so the box is never seen at the old offset. In a passive effect the wrong frame paints
 * first and the transcript visibly jumps.
 *
 * Prompts are found by `data-turn-prompt`, on the bubble of every message the user wrote and of the
 * optimistic one standing in for it. Positions come from `getBoundingClientRect` against the box,
 * not `offsetTop`, so a positioned element somewhere between a bubble and the box cannot move the
 * origin they are measured from.
 */

import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  FRESH,
  jumped,
  leftAt,
  planScroll,
  type ScrollMemory,
  settled,
} from "./transcript-scroll.ts";

/**
 * How long a jump may hold the box before it is let go regardless: longer than a browser's smooth
 * scroll takes over a long conversation, short enough that a lost one is not noticed.
 */
const JUMP_DEADLINE_MS = 2000;

/**
 * Keys that scroll the box, and so cancel a smooth scroll in flight. Any other key — Tab between
 * fold buttons, a copy — leaves the scroll running, so it must leave the hold too.
 */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/**
 * Whether the reader just took the box over from a smooth scroll. A wheel or a touch always
 * does. A press does only on the box itself, which is its scrollbar: a click on a fold button
 * or on text inside it leaves the scroll running, and letting go then handed the box to
 * following mid-flight.
 */
function takesOver(event: Event, box: HTMLElement): boolean {
  if (event.type === "keydown") return event instanceof KeyboardEvent && SCROLL_KEYS.has(event.key);
  if (event.type === "pointerdown") return event.target === box;
  return true;
}

/** What a prompt bubble carries so the box can find it. */
const TURN_PROMPT = "[data-turn-prompt]";

export type TranscriptScroll<T extends HTMLElement> = {
  /** The scrolling box. */
  scroller: RefObject<T | null>;
  /** An empty element after everything in the box, whose height is the end space. */
  room: RefObject<HTMLDivElement | null>;
  /**
   * Sends the box to an offset on the reader's behalf — the turn minimap's click — letting go of
   * the anchor and of following first. See "Jumping" in `transcript-scroll.ts`.
   */
  jump: (top: number, smooth: boolean) => void;
};

export function useTranscriptScroll<T extends HTMLElement>({
  signal,
  sending,
  steering,
  working,
}: {
  /**
   * What "there is something new to see" means to the caller — a count, or several joined into
   * one string. **One value rather than a dependency array**, so the effect's own list stays a
   * literal: a caller passing `[a, b]` builds a new array every render, which no linter can
   * verify and which would run this on every frame.
   */
  signal: unknown;
  /** A message from this tab that opens a turn is on its way. See `ScrollReading`. */
  sending: boolean;
  /** A message from this tab sent into the running turn is on its way. */
  steering: boolean;
  /** The newest response has started working. */
  working: boolean;
}): TranscriptScroll<T> {
  const scroller = useRef<T>(null);
  const room = useRef<HTMLDivElement>(null);
  const memory = useRef<ScrollMemory>(FRESH);

  // The signal is a *trigger*, not a value the effect reads — it is the caller's way of saying
  // "there is new content below". So it is legitimately an unused dependency, and the rule that
  // wants it removed would leave an effect that never runs again after mount.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box === null) return;

    const origin = box.getBoundingClientRect().top - box.scrollTop;
    const promptTops = Array.from(
      box.querySelectorAll(TURN_PROMPT),
      (prompt) => prompt.getBoundingClientRect().top - origin,
    );
    const spacer = room.current;
    // Where the content ends is where the end space begins, plus the padding that keeps the last
    // line clear of the composer. `scrollHeight` cannot say it: it is never less than the box.
    const contentEnd =
      spacer === null
        ? box.scrollHeight
        : spacer.getBoundingClientRect().top -
          origin +
          (Number.parseFloat(getComputedStyle(box).paddingBottom) || 0);

    const plan = planScroll(memory.current, {
      promptTops,
      contentEnd,
      clientHeight: box.clientHeight,
      scrollTop: box.scrollTop,
      bottom: Math.max(0, box.scrollHeight - box.clientHeight),
      sending,
      steering,
      working,
    });

    if (spacer !== null) spacer.style.height = `${plan.space}px`;
    // Read after the end space is set, which lays the box out again: the bottom moved with it.
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    if (plan.scroll === "bottom") box.scrollTop = bottom;
    else if (plan.scroll !== undefined) box.scrollTop = Math.min(bottom, plan.scroll);

    memory.current = leftAt(plan.memory, box.scrollTop, box.scrollHeight);
  }, [signal, sending, steering, working]);

  // Lets go of a jump that will not arrive: see "Jumping" in `transcript-scroll.ts`.
  const letGo = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => letGo.current?.(), []);

  const jump = useCallback((top: number, smooth: boolean) => {
    const box = scroller.current;
    if (box === null) return;
    letGo.current?.();
    const to = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, top));
    // Settled first: this call's `scrollTo` stops any jump still in flight, even when it is to
    // where the box already is, and that jump's target must not be held afterwards.
    memory.current = jumped(settled(memory.current), box.scrollTop, to);
    const done = new AbortController();
    const release = (event?: Event) => {
      if (event !== undefined && !takesOver(event, box)) return;
      memory.current = settled(memory.current);
      cleanUp();
    };
    const timer = setTimeout(() => release(), JUMP_DEADLINE_MS);
    const cleanUp = () => {
      clearTimeout(timer);
      done.abort();
      letGo.current = undefined;
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
      box.addEventListener(type, release, { passive: true, signal: done.signal });
    letGo.current = cleanUp;
    box.scrollTo({ top: to, behavior: smooth ? "smooth" : "instant" });
  }, []);

  return { scroller, room, jump };
}
