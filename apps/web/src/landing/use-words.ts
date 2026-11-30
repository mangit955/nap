"use client";

/**
 * Text arriving a word at a time over `durationMs`: the hero's prompt typed into the composer, and
 * its reply streaming in. Whole words, because a picture typing a letter at a time is a typing
 * demo, and a reader's eye follows words.
 *
 * It starts when `active` turns true and runs once. Until then it is empty. Turning `active` off
 * stops it where it is; the hero only does that once its beat has moved on and the text is no
 * longer drawn.
 */

import { useEffect, useState } from "react";

/** How often a word may land: fast enough to read as typing, slow enough to cost nothing. */
const TICK_MS = 40;

export function useWords(text: string, durationMs: number, active: boolean): string {
  const [count, setCount] = useState(0);
  const words = text.split(" ");
  const total = words.length;
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const next = Math.min(total, Math.ceil(((Date.now() - started) / durationMs) * total));
      setCount((current) => Math.max(current, next));
      if (next >= total) clearInterval(timer);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [active, durationMs, total]);
  return words.slice(0, count).join(" ");
}
