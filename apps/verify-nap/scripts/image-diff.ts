/**
 * Compares two screenshots pixel by pixel: how many pixels changed, the box that holds them, and
 * an image that shows where. UI proof is a before/after pair, and judging "did anything else
 * move?" by eye misses a one-pixel border; agents reached for Python's PIL instead, which this
 * machine's Python does not have. Decoding and encoding PNGs is the caller's (`verify-nap diff`).
 */
import type { Result } from "@nap/shared/result";

/** Raw pixels, four bytes (red, green, blue, alpha) per pixel, row by row. */
export type Rgba = { width: number; height: number; data: Uint8Array };

export type ImageDiff = {
  changed: number;
  total: number;
  /** The smallest rectangle holding every changed pixel; null when none changed. */
  box: { x: number; y: number; width: number; height: number } | null;
  /** RGBA: changed pixels red, the rest the after image in faded grey for orientation. */
  diff: Uint8Array;
};

/**
 * A pixel counts as changed when any channel moved by more than `tolerance` (0–255). Images of
 * different sizes are refused: a resized viewport is a different screenshot, not a change.
 */
export function diffImages(
  before: Rgba,
  after: Rgba,
  tolerance: number,
): Result<ImageDiff, string> {
  if (before.width !== after.width || before.height !== after.height) {
    return {
      ok: false,
      error: `sizes differ: before is ${before.width}×${before.height}, after is ${after.width}×${after.height}`,
    };
  }
  const { width, height } = after;
  const diff = new Uint8Array(width * height * 4);
  let changed = 0;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let moved = false;
      for (let c = 0; c < 4; c++) {
        if (Math.abs((before.data[i + c] ?? 0) - (after.data[i + c] ?? 0)) > tolerance)
          moved = true;
      }
      if (moved) {
        changed++;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
        diff.set([255, 0, 0, 255], i);
      } else {
        const r = after.data[i] ?? 0;
        const g = after.data[i + 1] ?? 0;
        const b = after.data[i + 2] ?? 0;
        // Luminance, lifted toward white so the red marks are what the eye finds first.
        const grey = Math.round(160 + 0.37 * (0.299 * r + 0.587 * g + 0.114 * b));
        diff.set([grey, grey, grey, 255], i);
      }
    }
  }
  const box =
    changed === 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  return { ok: true, value: { changed, total: width * height, box, diff } };
}
