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
 * When a jump is over is asked of the scroll itself, never guessed from the reader's inputs: which
 * inputs cancel a smooth scroll differs by browser and by what has focus (a click beside the lane
 * does not; Space on a focused button does not; focusing an offscreen control does), and every
 * wrong guess handed the box to following mid-flight.
 *
 * Where `scrollTo` returns a promise (CSSOM View; current Chrome), it settles when the scroll
 * ends for any reason — arrived, interrupted, or cancelled where it stood — and that is the whole
 * answer: it survives a busy main thread or a hidden tab pausing the frames. Elsewhere the box's
 * own motion stands in for it: a smooth scroll moves the box every frame, so this long with no
 * `scroll` event means it has ended or never started. That fallback cannot tell a stalled frame
 * from an ended scroll; see `docs/gotchas/web.md`.
 */
const STILL_MS = 150;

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
    let still: ReturnType<typeof setTimeout> | undefined;
    const cleanUp = () => {
      clearTimeout(still);
      done.abort();
      if (letGo.current === cleanUp) letGo.current = undefined;
    };
    const release = () => {
      // A later jump has taken over: this one's ending is not its to report.
      if (done.signal.aborted) return;
      memory.current = settled(memory.current);
      cleanUp();
    };
    letGo.current = cleanUp;
    // Typed `void` by the DOM library, which predates the promise.
    const ended: unknown = box.scrollTo({ top: to, behavior: smooth ? "smooth" : "instant" });
    if (ended instanceof Promise) {
      ended.then(release, release);
      return;
    }
    const moved = () => {
      clearTimeout(still);
      still = setTimeout(release, STILL_MS);
    };
    moved();
    box.addEventListener("scroll", moved, { passive: true, signal: done.signal });
  }, []);

  return { scroller, room, jump };
}
