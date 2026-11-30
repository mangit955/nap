"use client";

/**
 * The turn minimap: a column of short ticks at the chat's left edge, one per prompt, to see how
 * long a conversation is and jump about it. Hovering a tick previews its turn; clicking goes
 * there. A rebuild of T3 Code's timeline minimap; the numbers and the rules for them are in
 * `turn-minimap-model.ts`.
 *
 * Drawn over the conversation as the scroller's sibling, not inside it, so it stays put while the
 * transcript scrolls under it. Two things follow from that: a wheel over it has to be handed on
 * to the scroller (`wheel-passthrough.ts`), and the ticks that light up for turns on screen are
 * written straight to the DOM from a scroll listener, so scrolling renders nothing in React.
 *
 * Adapted from T3 Code (MIT — see apps/web/THIRD_PARTY_NOTICES.md).
 */

import { ChevronDown, ChevronUp } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Tooltip } from "../ui/tooltip.tsx";
import type { TranscriptItem } from "./transcript.ts";
import { ANCHOR_MARGIN } from "./transcript-scroll.ts";
import {
  chevronsInteractive,
  currentEntry,
  entriesInView,
  entryAtPointer,
  hitStrip,
  MIN_ENTRIES,
  type PromptBox,
  persistent,
  previewText,
  railHeight,
  railPercent,
  type TurnEntry,
  tickCount,
  tickOf,
  tickScale,
  turnEntries,
  turnSummary,
} from "./turn-minimap-model.ts";
import { passWheelTo, prefersReducedMotion } from "./wheel-passthrough.ts";

/** The conversation's lane (`max-w-[46rem]`), whose margin to the left is the minimap's gutter. */
const LANE_REM = 46;

/**
 * The room left of the conversation's lane. Measured from a lane itself (`data-chat-lane`), since
 * what sits beside the lane — the thread details drawn inline — moves it off the centre; the
 * arithmetic is only for a box with no lane drawn yet.
 */
function gutterOf(box: HTMLElement): number {
  const lane = box.querySelector("[data-chat-lane]");
  if (lane !== null)
    return Math.max(0, lane.getBoundingClientRect().left - box.getBoundingClientRect().left);
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const width = box.clientWidth;
  return Math.max(0, (width - Math.min(width, LANE_REM * rem)) / 2);
}

/** Calls `done` once no mouse button is held, and returns how to stop waiting. */
function onRelease(done: () => void): () => void {
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons === 0) {
      stop();
      done();
    }
  };
  const stop = () => {
    window.removeEventListener("mouseup", check);
    window.removeEventListener("mousemove", check);
  };
  window.addEventListener("mouseup", check);
  window.addEventListener("mousemove", check);
  return stop;
}

export function TurnMinimap({
  items,
  pending,
  scroller,
  signal,
  onJump,
}: {
  /** The transcript, already folded. */
  items: readonly TranscriptItem[];
  /** The optimistic prompt, when it is drawn below the transcript. */
  pending: string | undefined;
  scroller: RefObject<HTMLElement | null>;
  /** Changes whenever the conversation's content may have moved, so ticks are measured again. */
  signal: unknown;
  /** Sends the conversation to an offset, letting go of anything holding it. */
  onJump: (top: number, smooth: boolean) => void;
}) {
  const entries = useMemo(() => turnEntries(items, pending), [items, pending]);
  const count = entries.length;
  const [gutter, setGutter] = useState(0);
  // One state, so a scroll that changes both re-renders once.
  const [place, setPlace] = useState<{ current: number | null; atEnd: boolean }>({
    current: null,
    atEnd: false,
  });
  const { current, atEnd } = place;
  // Below two turns nothing is drawn, so nothing is measured either: opening a short project
  // must cost no renders for a rail it never shows (`open-cost.test.tsx` counts them).
  const shown = count >= MIN_ENTRIES;
  const [hovered, setHovered] = useState<number | null>(null);
  const [railPx, setRailPx] = useState(0);
  // A selection drag that wandered over the rail: it must not start hovering or clicking ticks.
  const [suppressed, setSuppressed] = useState(false);
  const pressedInside = useRef(false);
  const releases = useRef(new Set<() => void>());
  const ticks = useRef<(HTMLSpanElement | null)[]>([]);
  const frame = useRef<number | null>(null);

  const ticksDrawn = tickCount(count, railPx);
  const focus = hovered !== null && hovered < count ? hovered : null;

  /** Where each drawn prompt is, in the scroller's coordinates, by entry. */
  const measurePrompts = useCallback(
    (box: HTMLElement): (PromptBox | undefined)[] => {
      const origin = box.getBoundingClientRect().top - box.scrollTop;
      // One pass over the bubbles, not a query per entry: this runs on every scroll frame.
      const bubbles = new Map<string, Element>();
      for (const bubble of box.querySelectorAll<HTMLElement>("[data-turn-prompt]"))
        bubbles.set(bubble.dataset.turnPrompt ?? "", bubble);
      return entries.map((entry) => {
        const bubble = bubbles.get(entry.id);
        if (bubble === undefined) return undefined;
        const rect = bubble.getBoundingClientRect();
        return { top: rect.top - origin, bottom: rect.bottom - origin };
      });
    },
    [entries],
  );

  const measure = useCallback(() => {
    const box = scroller.current;
    if (box === null || !shown) return;
    const next = gutterOf(box);
    setGutter((was) => (was === next ? was : next));
    const viewTop = box.scrollTop;
    const viewBottom = viewTop + box.clientHeight;
    const found = measurePrompts(box).flatMap((prompt, index) =>
      prompt === undefined ? [] : [{ index, prompt }],
    );
    const boxes = found.map(({ prompt }) => prompt);
    const reading = currentEntry(boxes, viewTop, viewBottom);
    const now = reading === null ? null : (found[reading]?.index ?? null);
    const end = box.scrollHeight - box.scrollTop - box.clientHeight <= 1;
    setPlace((was) =>
      was.current === now && was.atEnd === end ? was : { current: now, atEnd: end },
    );
    // Written to the ticks directly: a scroll repaints two attributes, not the whole rail.
    const lit = new Map<number, boolean>();
    for (const [at, inView] of entriesInView(boxes, viewTop, viewBottom).entries()) {
      const entry = found[at]?.index;
      if (entry === undefined) continue;
      const tick = tickOf(entry, count, ticksDrawn);
      lit.set(tick, inView || lit.get(tick) === true);
    }
    for (const [index, tick] of ticks.current.entries()) {
      if (tick === null) continue;
      const value = lit.get(index) === true ? "true" : "false";
      if (tick.dataset.inView !== value) tick.dataset.inView = value;
    }
  }, [scroller, shown, measurePrompts, count, ticksDrawn]);

  const schedule = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      measure();
    });
  }, [measure]);

  // Measured again after every render that may have moved a prompt, and on every scroll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signal` is a trigger, as in `useTranscriptScroll`.
  useLayoutEffect(() => {
    measure();
  }, [measure, signal]);

  useEffect(() => {
    const box = scroller.current;
    if (box === null || !shown) return;
    box.addEventListener("scroll", schedule, { passive: true });
    return () => {
      box.removeEventListener("scroll", schedule);
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [scroller, shown, schedule]);

  // Prompts move without a scroll or a new event: a fold opening above one, the pane resizing,
  // the thread details opening beside the lane. The box and what it holds are watched for that,
  // and observed afresh after each change of content, since its children come and go.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signal` is a trigger, as above.
  useEffect(() => {
    const box = scroller.current;
    if (box === null || !shown) return;
    const observer = new ResizeObserver(schedule);
    observer.observe(box);
    for (const child of box.children) observer.observe(child);
    return () => observer.disconnect();
  }, [scroller, shown, schedule, signal]);

  useEffect(() => {
    const waiting = releases.current;
    return () => {
      for (const stop of waiting) stop();
    };
  }, []);

  const waitForRelease = (done: () => void) => {
    const stop = onRelease(() => {
      releases.current.delete(stop);
      done();
    });
    releases.current.add(stop);
  };

  const container = useCallback(
    (element: HTMLDivElement | null) => {
      if (element === null) return;
      const wheel = (event: WheelEvent) => {
        const box = scroller.current;
        if (box !== null) passWheelTo(event, box);
      };
      element.addEventListener("wheel", wheel, { passive: false });
      return () => element.removeEventListener("wheel", wheel);
    },
    [scroller],
  );

  const rail = useCallback((element: HTMLDivElement | null) => {
    if (element === null) return;
    setRailPx(element.getBoundingClientRect().height);
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) setRailPx(entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  if (count < MIN_ENTRIES) return null;

  const select = (entry: TurnEntry | undefined) => {
    const box = scroller.current;
    if (entry === undefined || box === null) return;
    const prompt = measurePrompts(box)[entries.indexOf(entry)];
    if (prompt === undefined) return;
    onJump(prompt.top - ANCHOR_MARGIN, !prefersReducedMotion());
  };

  const pointed = (event: MouseEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return entryAtPointer({
      count,
      railTop: box.top,
      railHeight: box.height,
      pointerY: event.clientY,
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const move = (to: number) => {
      event.preventDefault();
      setHovered(Math.max(0, Math.min(count - 1, to)));
    };
    if (event.key === "ArrowDown") move((focus ?? 0) + 1);
    else if (event.key === "ArrowUp") move((focus ?? 0) - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      // The turn the control is named for, as a pointerless click does: with the pointer gone
      // from the rail the preview is cleared, but the rail still has focus and a name.
      select(target);
    }
  };

  const always = persistent(gutter);
  const strip = hitStrip(gutter);
  const chevrons = chevronsInteractive(strip.width) && !suppressed;
  const reading = current !== null && current < count ? current : null;
  const previous = reading === null ? undefined : entries[reading - 1];
  const next = reading === null || atEnd ? undefined : entries[reading + 1];
  const focusTick = focus === null ? null : tickOf(focus, count, ticksDrawn);
  const buckets: TurnEntry[][] = Array.from({ length: ticksDrawn }, () => []);
  for (const [index, entry] of entries.entries())
    buckets[tickOf(index, count, ticksDrawn)]?.push(entry);
  const card = focus === null ? undefined : entries[focus];
  const cardUser = card === undefined ? null : previewText(card.userText);
  // The control is named for the message it would go to: the one previewed, else the one read.
  const target = entries[focus ?? reading ?? 0];
  const targetUser = target === undefined ? null : previewText(target.userText);

  return (
    <div
      ref={container}
      data-testid="turn-minimap"
      data-persistent-gutter={always ? "true" : "false"}
      // Never on a touch screen: there is no hover to preview with, and the edge belongs to the
      // system's back gesture.
      className={`group/minimap pointer-events-none absolute inset-y-0 left-0 z-40 hidden w-18 [@media(pointer:fine)]:block ${
        always
          ? "opacity-100"
          : "opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100"
      }`}
    >
      <div className="relative h-full w-full select-none">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: these only watch mouse buttons, to keep a text selection dragged across the rail from hovering or clicking it; the button inside is the control. */}
        <div
          ref={rail}
          data-testid="turn-minimap-rail"
          className={`absolute top-1/2 -translate-y-1/2 ${
            strip.width > 0 && !suppressed ? "pointer-events-auto" : "pointer-events-none"
          }`}
          style={{ height: railHeight(count), left: strip.left, width: strip.width }}
          onMouseDown={() => {
            if (pressedInside.current) return;
            pressedInside.current = true;
            waitForRelease(() => {
              pressedInside.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedInside.current || suppressed) return;
            setSuppressed(true);
            waitForRelease(() => setSuppressed(false));
          }}
        >
          <Chevron
            direction="previous"
            disabled={previous === undefined}
            interactive={chevrons}
            onClick={() => select(previous)}
          />
          <button
            type="button"
            aria-label={`Jump to message: ${targetUser ?? "User message"}`}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-inset"
            // Never takes focus or the reader's selection from the conversation on a click.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={(event) => {
              if (event.buttons === 0 || pressedInside.current) setHovered(pointed(event));
            }}
            onMouseLeave={() => setHovered(null)}
            onFocus={() => setHovered((was) => was ?? reading ?? 0)}
            onBlur={() => setHovered(null)}
            onClick={(event) => {
              // A click with no pointer behind it — a screen reader's or a switch's — has no
              // height on the rail to read: it means the message the control is named for.
              if (event.detail === 0) {
                select(target);
                return;
              }
              const index = pointed(event);
              if (index !== null) select(entries[index]);
              event.currentTarget.blur();
            }}
            onKeyDown={onKeyDown}
          >
            {buckets.map((bucket, index) => {
              const distance = focusTick === null ? null : Math.abs(index - focusTick);
              return (
                <span
                  key={bucket[0]?.id ?? index}
                  ref={(element) => {
                    ticks.current[index] = element;
                  }}
                  aria-hidden="true"
                  data-turn-tick={index}
                  className={`pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-[scale] duration-150 after:absolute after:inset-0 after:rounded-full after:bg-ink/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100 ${
                    distance === 0 ? "bg-muted/60" : "bg-muted/25"
                  }`}
                  style={{
                    top: `${railPercent(index, ticksDrawn)}%`,
                    scale: `${tickScale(distance)} 1`,
                  }}
                />
              );
            })}
            {card !== undefined && focus !== null && (
              <TurnCard entry={card} user={cardUser} top={railPercent(focus, count)} />
            )}
          </button>
          <Chevron
            direction="next"
            disabled={next === undefined}
            interactive={chevrons}
            onClick={() => select(next)}
          />
        </div>
      </div>
    </div>
  );
}

function TurnCard({ entry, user, top }: { entry: TurnEntry; user: string | null; top: number }) {
  const assistant = previewText(entry.assistantText);
  const { work, ending } = turnSummary(entry);
  return (
    <span
      data-testid="turn-minimap-card"
      className="pointer-events-none absolute left-8 w-80 -translate-y-1/2"
      style={{ top: `${top}%` }}
    >
      <span className="composer-surface block rounded-xl p-3 text-left text-ink">
        <span className="block truncate text-sm font-medium leading-5">
          {user ?? "User message"}
        </span>
        {assistant !== null && (
          <span className="mt-1 line-clamp-3 max-h-[3.75rem] overflow-hidden text-sm leading-5 text-muted">
            {assistant}
          </span>
        )}
        {(work !== null || ending !== null) && (
          <span className="mt-2 flex items-center gap-1.5 text-xs leading-4 text-muted tabular-nums">
            {work}
            {work !== null && ending !== null && <span aria-hidden="true">·</span>}
            {ending !== null && (
              <span className={ending === "Failed" ? "text-danger" : undefined}>{ending}</span>
            )}
          </span>
        )}
      </span>
    </span>
  );
}

function Chevron({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  onClick: () => void;
}) {
  const previous = direction === "previous";
  const label = previous ? "Previous turn" : "Next turn";
  const Icon = previous ? ChevronUp : ChevronDown;
  return (
    <span
      className={`absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 ${
        interactive ? "pointer-events-auto" : "pointer-events-none"
      } ${previous ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]"}`}
    >
      <Tooltip label={label} side={previous ? "top" : "bottom"}>
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          // Below the width that takes a click, not reachable by Tab either; the rail's own
          // arrow keys do the same job.
          tabIndex={interactive ? undefined : -1}
          onClick={onClick}
          className="grid size-5 place-items-center rounded text-ink/90 hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <Icon className="size-4" aria-hidden="true" />
        </button>
      </Tooltip>
    </span>
  );
}
