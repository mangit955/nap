"use client";

/**
 * How many of a row picture's beats are on show, so a picture can tell its story in order rather
 * than all at once: a test failing, then the agent explaining, then the checks passing.
 *
 * It follows the row's reveal (`use-reveal.ts`), and keeps that hook's rule of starting visible.
 * **`idle`** shows every beat: it is the server's HTML, a page whose script never ran, and every
 * page a reader with reduced motion sees, so each of them gets the finished picture. **`pending`**
 * shows the first beat: the row is hidden and waiting to be scrolled to, so nothing seen is taken
 * away. **`in`** starts the clock, and each later beat arrives `beats[i]` milliseconds after the
 * row did. It plays once and never goes back, because the reveal never does.
 */

import { useEffect, useState } from "react";
import type { RevealState } from "./use-reveal.ts";

export function useBeats(state: RevealState, beats: readonly number[]): number {
  const total = beats.length + 1;
  const [played, setPlayed] = useState(1);
  useEffect(() => {
    if (state !== "in") return;
    const timers = beats.map((at, index) => setTimeout(() => setPlayed(index + 2), at));
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [state, beats]);
  return state === "idle" ? total : state === "pending" ? 1 : played;
}
