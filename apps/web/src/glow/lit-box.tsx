"use client";

/**
 * A box that holds its shape, with a pulse of light running its rim.
 *
 * The computer pane lights its status cards with it — "Connecting to Nap's computer…" and the
 * messages shown over the desktop frame — so a wait reads as something working rather than as a
 * stalled page. Each beat rolls a palette, runs the light once round the rim, and goes dark. The
 * mask is a raster sized to one box, and this box only changes size when the window does, which
 * `useRimMask` already debounces.
 *
 * It is not `aria-hidden`: the card's message is inside it, and a screen reader has to reach it.
 */

import { type ReactNode, type RefObject, useRef } from "react";
import { RimGlow } from "./rim-glow.tsx";
import { useAiPulse } from "./use-pulse.ts";
import { useRimMask } from "./use-rim-mask.ts";

/** Must match the `ai-pulse` keyframes in `globals.css`. */
const PULSE_MS = 1600;

/**
 * The same dark time as the computer pane's other lights (its live button and the frame's rim
 * while the agent drives), so lights on one pane keep one rhythm. Long on purpose: these cards
 * hold a message somebody is reading while they wait, and a light that came round every couple of
 * seconds beside it would be something to look away from rather than atmosphere.
 */
const GAP_MS = 3400;

export function LitBox({
  paletteRef,
  radius = 14,
  faceClassName = "",
  children,
}: {
  /**
   * The element the palette is written to. Custom properties inherit, so writing to an ancestor
   * — the computer pane passes the frame that holds the card — lets one roll colour everything
   * beneath it. The rim reads the colours wherever they land, so the box itself also works.
   */
  paletteRef: RefObject<HTMLElement | null>;
  radius?: number;
  faceClassName?: string;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const layers = useRimMask(body, radius);

  useAiPulse({ ref: body, paletteRef, pulseMs: PULSE_MS, gapMs: GAP_MS });

  return (
    <div
      ref={body}
      // The one pixel of padding *is* the gap the ring lives in; the face's radius is one less so
      // the two stay concentric.
      className="ai-lights relative w-full p-px"
      style={{ borderRadius: `${radius}px` }}
    >
      <RimGlow layers={layers} />

      <div
        className={`relative ${faceClassName}`}
        style={{ borderRadius: `${Math.max(0, radius - 1)}px` }}
      >
        {children}
      </div>
    </div>
  );
}
