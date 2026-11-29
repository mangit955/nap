import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTranscriptScroll } from "./use-transcript-scroll.ts";

/**
 * Following a turn as it is written.
 *
 * jsdom lays nothing out — every element reports a `scrollHeight` and `clientHeight` of zero, and
 * a `scrollTop` that never moves on its own — so the box's metrics are defined on the node
 * directly. That is not a workaround *around* the hook: its whole rule is arithmetic over those
 * three numbers, and defining them is how a test states "the reader is 400px up".
 *
 * Each case drives the real sequence rather than a snapshot of it: mount, then move the reader,
 * then grow the content. The distinction the hook exists to make — was the reader at the bottom
 * *before* this content arrived — is invisible to a test that only sets up an end state.
 */

/** A scroll box whose metrics a test controls, and which records where it was scrolled to. */
function fitOut(node: HTMLElement, scrollHeight: number, clientHeight: number) {
  let top = 0;

  grow(node, scrollHeight);
  Object.defineProperty(node, "clientHeight", { value: clientHeight, configurable: true });
  Object.defineProperty(node, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (next: number) => {
      top = next;
    },
  });
}

function grow(node: HTMLElement, scrollHeight: number) {
  Object.defineProperty(node, "scrollHeight", { value: scrollHeight, configurable: true });
}

/** Set by the pane on each render, so a test can jump the way the turn minimap does. */
let jumpTo: ((top: number, smooth: boolean) => void) | undefined;

function Pane({ count }: { count: number }) {
  const { scroller, jump } = useTranscriptScroll<HTMLDivElement>({
    signal: count,
    sending: false,
    steering: false,
    working: false,
  });

  jumpTo = jump;
  return (
    <div ref={scroller} data-testid="pane">
      {count}
    </div>
  );
}

/** Mounts the pane with a box 400 tall holding 1000 of content, already scrolled to the bottom. */
function mount() {
  const view = render(<div />);
  let pane: HTMLElement | undefined;

  const show = (count: number) => {
    view.rerender(<Pane count={count} />);
    pane ??= view.getByTestId("pane");
    return pane;
  };

  // Laid out before the hook's first effect can read it: the element has to exist, so the pane
  // is rendered once with no metrics, given them, and rendered again.
  view.rerender(<Pane count={0} />);
  fitOut(view.getByTestId("pane"), 1000, 400);
  return { pane: show(1), show };
}

describe("following the transcript", () => {
  it("scrolls to the bottom when the reader is already there", () => {
    // The ordinary case: a turn is running, the reader is watching it, and each event that
    // lands has to be visible without them touching the wheel.
    const { pane, show } = mount();
    expect(pane.scrollTop).toBe(600);

    grow(pane, 1200);
    show(2);

    expect(pane.scrollTop).toBe(800);
  });

  it("leaves the reader alone when they have scrolled up", () => {
    // Somebody reading the diff from four tool calls ago must not be yanked to the bottom
    // because the agent printed another line. This is the case that makes the hook worth a
    // rule rather than a `scrollIntoView` on every render.
    const { pane, show } = mount();

    pane.scrollTop = 120;
    grow(pane, 1200);
    show(2);

    expect(pane.scrollTop).toBe(120);
  });

  it("counts a reader a little way off the bottom as still watching", () => {
    // Exactly pinned is too strict: a trackpad's inertia leaves a box a few pixels short, and a
    // transcript that stopped following after a nudge would look broken.
    const { pane, show } = mount();

    pane.scrollTop = 580;
    grow(pane, 1200);
    show(2);

    expect(pane.scrollTop).toBe(800);
  });

  it("goes to the bottom on the first render, wherever the box starts", () => {
    // Opening a project replays its whole log. The interesting end of a transcript is the
    // newest event, and landing at the top means scrolling past an hour of tool calls to find
    // out what the app currently is.
    const { pane } = mount();

    expect(pane.scrollTop).toBe(600);
  });

  it("stays put when there is nothing to scroll", () => {
    const view = render(<Pane count={1} />);
    const pane = view.getByTestId("pane");
    fitOut(pane, 200, 400);

    view.rerender(<Pane count={2} />);

    // A short transcript would otherwise be given a negative offset, which browsers clamp but
    // jsdom faithfully stores.
    expect(pane.scrollTop).toBe(0);
  });
});

describe("a jump from the turn minimap", () => {
  it("is not undone by content arriving before the smooth scroll has started", () => {
    const { pane, show } = mount();
    // A smooth scroll records the request and moves the box only from the next frame.
    const scrollTo = vi.fn();
    pane.scrollTo = scrollTo as typeof pane.scrollTo;

    act(() => jumpTo?.(100, true));
    expect(scrollTo).toHaveBeenCalledWith({ top: 100, behavior: "smooth" });

    grow(pane, 1200);
    show(2);
    // Without the jump, a reader at the bottom is followed to the new end, 800.
    expect(pane.scrollTop).toBe(600);

    pane.scrollTop = 100;
    grow(pane, 1400);
    show(3);
    expect(pane.scrollTop).toBe(100);
  });

  it("holds for as long as the box keeps moving, whatever the reader presses", () => {
    vi.useFakeTimers();
    try {
      const { pane, show } = mount();
      pane.scrollTo = vi.fn() as typeof pane.scrollTo;
      act(() => jumpTo?.(100, true));

      // A smooth scroll's slow first frames, all still within reach of the old bottom (600), with
      // a streamed line landing after each. Clicks and keys in the conversation in between —
      // which may or may not cancel it — are not what is watched; the motion is.
      for (const [step, top] of [595, 590, 580, 560].entries()) {
        vi.advanceTimersByTime(100);
        pane.scrollTop = top;
        fireEvent.scroll(pane);
        show(2 + step);
        expect(pane.scrollTop).toBe(top);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go once the box has been still, as after a wheel cancels the scroll", () => {
    vi.useFakeTimers();
    try {
      const { pane, show } = mount();
      pane.scrollTo = vi.fn() as typeof pane.scrollTo;
      act(() => jumpTo?.(100, true));
      // The scroll took one step and was stopped near the old bottom.
      pane.scrollTop = 590;
      fireEvent.scroll(pane);
      show(2);
      expect(pane.scrollTop).toBe(590);

      vi.advanceTimersByTime(150);
      grow(pane, 1100);
      show(3);
      expect(pane.scrollTop).toBe(700);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go when the smooth scroll never starts", () => {
    vi.useFakeTimers();
    try {
      const { pane, show } = mount();
      pane.scrollTo = vi.fn() as typeof pane.scrollTo;
      act(() => jumpTo?.(100, true));

      vi.advanceTimersByTime(150);
      grow(pane, 1200);
      show(2);
      expect(pane.scrollTop).toBe(800);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of a jump still in flight when the next one goes nowhere", () => {
    const { pane, show } = mount();
    const scrollTo = vi.fn();
    pane.scrollTo = scrollTo as typeof pane.scrollTo;
    act(() => jumpTo?.(100, true));
    // Stopped part-way by the second jump's own scroll, to where the box already is.
    pane.scrollTop = 595;
    act(() => jumpTo?.(596, true));

    grow(pane, 1200);
    show(2);
    expect(pane.scrollTop).toBe(800);
  });

  describe("where scrollTo says when the scroll has ended", () => {
    /** A box whose `scrollTo` returns a promise, as current Chrome's does, settled by the test. */
    function promising(pane: HTMLElement) {
      const endings: (() => void)[] = [];
      pane.scrollTo = vi.fn(
        () => new Promise<void>((done) => endings.push(done)),
      ) as unknown as typeof pane.scrollTo;
      return (index: number) => endings[index]?.();
    }

    it("holds through any pause in the frames, until the scroll ends", async () => {
      vi.useFakeTimers();
      try {
        const { pane, show } = mount();
        const end = promising(pane);
        act(() => jumpTo?.(100, true));

        // A busy main thread or a hidden tab: no frame for over a second, the box still near
        // the old bottom, and streamed lines landing.
        vi.advanceTimersByTime(1500);
        pane.scrollTop = 590;
        grow(pane, 1100);
        show(2);
        expect(pane.scrollTop).toBe(590);

        // It ends where it was stopped, and the reader is followed from there as usual.
        await act(async () => end(0));
        grow(pane, 1200);
        show(3);
        expect(pane.scrollTop).toBe(590);
        // The reader scrolls back to the end, and is followed again.
        pane.scrollTop = 800;
        grow(pane, 1300);
        show(4);
        expect(pane.scrollTop).toBe(900);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not let an earlier jump's ending release the one after it", async () => {
      const { pane, show } = mount();
      const end = promising(pane);
      act(() => jumpTo?.(100, true));
      act(() => jumpTo?.(300, true));

      // The second jump interrupts the first, whose promise settles now.
      await act(async () => end(0));
      grow(pane, 1200);
      show(2);
      expect(pane.scrollTop).toBe(600);
    });
  });
});
