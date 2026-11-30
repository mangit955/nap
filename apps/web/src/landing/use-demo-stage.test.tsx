import { act, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEMO_STAGES,
  READY_WAIT_MS,
  SERVER_STAGE,
  STAGE_AT_MS,
  useDemoStage,
} from "./use-demo-stage.ts";

/**
 * The hero's session plays its run once, when somebody can see it. Every test is one of the
 * ways that could go wrong: playing to nobody, never finishing, or animating for a visitor who
 * asked for no motion.
 *
 * `testing/setup.ts` installs a no-op `IntersectionObserver` only when there is none, so this
 * puts back whatever was there, as `use-reveal.test.tsx` does.
 */

type Callback = ConstructorParameters<typeof IntersectionObserver>[0];

let fire: Callback | undefined;
let observers = 0;
// A disconnected observer delivers nothing more, as a real one does.
let connected = false;
let original: typeof IntersectionObserver | undefined;
let reduce = false;
let motionChanged: ((event: { matches: boolean }) => void) | undefined;

class FakeObserver {
  constructor(callback: Callback) {
    fire = callback;
    observers += 1;
    connected = true;
  }
  observe() {}
  unobserve() {}
  disconnect() {
    connected = false;
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** `queued` delivers an entry the observer had queued before it was disconnected, which a real
 *  observer may still hand over. */
function intersect(
  isIntersecting = true,
  { queued = false, ratio = isIntersecting ? 1 : 0, shown = 0, viewport = 900 } = {},
) {
  const callback = fire;
  if (callback === undefined) throw new Error("nothing ever observed the element");
  if (!connected && !queued) return;
  act(() => {
    callback(
      [
        {
          isIntersecting,
          intersectionRatio: ratio,
          intersectionRect: { height: shown },
          rootBounds: { height: viewport },
        } as IntersectionObserverEntry,
      ],
      undefined as unknown as IntersectionObserver,
    );
  });
}

function Stage({ ready }: { ready?: boolean }) {
  const { ref, stage, step } = useDemoStage<HTMLDivElement>(ready);
  return (
    <div ref={ref} data-step={step}>
      {stage}
    </div>
  );
}

const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  fire = undefined;
  observers = 0;
  connected = false;
  reduce = false;
  motionChanged = undefined;
  original = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: reduce && query.includes("reduce"),
        media: query,
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => {
          motionChanged = listener;
        },
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});

afterEach(() => {
  vi.useRealTimers();
  if (original !== undefined) globalThis.IntersectionObserver = original;
  vi.restoreAllMocks();
});

describe("the hero session's run", () => {
  it("waits at the first beat until it is on screen", () => {
    render(<Stage />);
    advance(STAGE_AT_MS.verified * 2);
    expect(screen.getByText("compose")).toBeInTheDocument();
  });

  it("does not start for an entry that is not intersecting", () => {
    render(<Stage />);
    intersect(false);
    advance(STAGE_AT_MS.verified * 2);
    expect(screen.getByText("compose")).toBeInTheDocument();
  });

  it("does not spend its one play on a sliver at the edge of the screen", () => {
    // An observer reports a first entry whatever its thresholds, and `isIntersecting` is true for
    // a single row of pixels. Starting there plays the run to somebody who cannot see it.
    render(<Stage />);
    intersect(true, { ratio: 0.05 });
    advance(STAGE_AT_MS.verified * 2);
    expect(screen.getByText("compose")).toBeInTheDocument();
    intersect(true, { ratio: 0.5 });
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verifying")).toBeInTheDocument();
  });

  it("waits for its first frame to be drawn before it starts the clock", () => {
    // The first beat's diff draws a moment after the page does. Starting before it would spend
    // the beat on "Loading diff…".
    const view = render(<Stage ready={false} />);
    intersect();
    advance(READY_WAIT_MS - 1);
    expect(screen.getByText("compose")).toHaveAttribute("data-step", "0");
    view.rerender(<Stage ready />);
    advance(STAGE_AT_MS.verifying - 1);
    expect(screen.getByText("plan-2")).toBeInTheDocument();
    advance(1);
    expect(screen.getByText("verifying")).toBeInTheDocument();
  });

  it("does not spend its play offscreen when the frame draws after the reader scrolled on", () => {
    const view = render(<Stage ready={false} />);
    intersect(true, { ratio: 0.5 });
    intersect(false);
    view.rerender(<Stage ready />);
    advance(STAGE_AT_MS.verified * 2);
    expect(screen.getByText("compose")).toBeInTheDocument();
    intersect(true, { ratio: 0.5 });
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verifying")).toBeInTheDocument();
  });

  it("plays in a window too short to show a third of it, once it fills most of the window", () => {
    // A 210px-tall window can show at most 31% of a 680px hero.
    render(<Stage />);
    intersect(true, { ratio: 0.31, shown: 210, viewport: 210 });
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verifying")).toBeInTheDocument();
  });

  it("starts anyway when the first frame never draws", () => {
    render(<Stage ready={false} />);
    intersect();
    advance(READY_WAIT_MS + STAGE_AT_MS.verifying);
    expect(screen.getByText("verifying")).toBeInTheDocument();
  });

  it("plays through verifying to verified once it is seen", () => {
    render(<Stage />);
    intersect();
    advance(STAGE_AT_MS.verifying - 1);
    expect(screen.getByText("plan-2")).toBeInTheDocument();
    advance(1);
    expect(screen.getByText("verifying")).toBeInTheDocument();
    advance(STAGE_AT_MS.verified - STAGE_AT_MS.verifying);
    expect(screen.getByText("verified")).toBeInTheDocument();
  });

  it("plays only once, however often it scrolls back into view", () => {
    render(<Stage />);
    intersect();
    advance(STAGE_AT_MS.verified);
    intersect(false);
    intersect();
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verified")).toBeInTheDocument();
  });

  it("shows the verified result at once when motion is reduced", () => {
    reduce = true;
    render(<Stage />);
    expect(screen.getByText("verified")).toBeInTheDocument();
    expect(observers).toBe(0);
  });

  it("finishes at once when reduced motion is turned on mid-run", () => {
    render(<Stage />);
    intersect();
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verifying")).toBeInTheDocument();
    act(() => motionChanged?.({ matches: true }));
    expect(screen.getByText("verified")).toBeInTheDocument();
  });

  it("stays finished when an entry queued before reduced motion arrives after it", () => {
    render(<Stage />);
    act(() => motionChanged?.({ matches: true }));
    intersect(true, { queued: true });
    advance(STAGE_AT_MS.verifying);
    expect(screen.getByText("verified")).toBeInTheDocument();
  });

  it("shows the verified result when nothing could ever report it on screen", () => {
    // @ts-expect-error -- a browser without the API
    globalThis.IntersectionObserver = undefined;
    render(<Stage />);
    expect(screen.getByText("verified")).toBeInTheDocument();
  });

  it("draws the working beat on the server, for a page whose script never runs", () => {
    expect(SERVER_STAGE).toBe("working");
    expect(renderToString(<Stage />)).toContain(">working<");
  });

  it("rewinds to the empty composer before it plays, and never shows the server's beat first", () => {
    render(<Stage />);
    expect(screen.getByText("compose")).toHaveAttribute("data-step", "0");
  });

  it("plays every beat in order, each at its time, counting them as it goes", () => {
    render(<Stage />);
    intersect();
    const seen: string[] = [];
    let at = 0;
    for (const [index, stage] of DEMO_STAGES.entries()) {
      advance(STAGE_AT_MS[stage] - at);
      at = STAGE_AT_MS[stage];
      const shown = screen.getByText(stage);
      expect(shown).toHaveAttribute("data-step", String(index + 1));
      seen.push(stage);
    }
    expect(seen).toEqual([...DEMO_STAGES]);
    expect(Object.values(STAGE_AT_MS)).toEqual(
      [...Object.values(STAGE_AT_MS)].sort((a, b) => a - b),
    );
  });
});
