/**
 * Scrolling the conversation with a wheel over something drawn on top of it.
 *
 * The turn minimap sits over the chat's left edge as a sibling of the scroller, not inside it, so
 * a wheel over it would otherwise scroll nothing. Its wheel is handed on: re-dispatched to the
 * scroller first, so anything listening there can still cancel it, then applied. A trackpad's
 * pixel deltas are already smooth and are applied as they come; a mouse wheel's notches jump, so
 * they are eased over 150ms instead, the way a browser eases its own. Any press or key cancels
 * the glide where it is. T3 Code's behaviour, from its shipped timeline.
 *
 * Adapted from T3 Code (MIT — see apps/web/THIRD_PARTY_NOTICES.md).
 */

const GLIDE_MS = 150;

/** How a trackpad reports itself in Chrome: `wheelDeltaY` is `deltaY` times -1 or -3, exactly. */
const TRACKPAD_RATIOS = [1, 3];

type Glide = {
  from: number;
  to: number;
  start: number;
  /** What the glide last wrote, so a scroll from elsewhere mid-glide moves both ends with it. */
  written: number;
  frame: number;
  interruptions: AbortController;
};

const glides = new WeakMap<HTMLElement, Glide>();

/** Whether a wheel event came from a trackpad (or anything else already smooth). */
export function isPixelPrecise(event: WheelEvent): boolean {
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return false;
  const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  return (
    legacy === undefined ||
    TRACKPAD_RATIOS.some((ratio) => Math.abs(legacy + ratio * event.deltaY) < 1)
  );
}

function stopGlide(box: HTMLElement): Glide | undefined {
  const glide = glides.get(box);
  if (glide === undefined) return undefined;
  cancelAnimationFrame(glide.frame);
  glide.interruptions.abort();
  glides.delete(box);
  return glide;
}

function glideBy(box: HTMLElement, delta: number): void {
  const previous = stopGlide(box);
  const now = box.scrollTop;
  // A notch during a glide adds to where that glide was going, not to where it has got to.
  const base = previous === undefined ? now : previous.to + now - previous.written;
  const glide: Glide = {
    from: now,
    to: Math.max(0, Math.min(box.scrollHeight - box.clientHeight, base + delta)),
    start: performance.now(),
    written: now,
    frame: 0,
    interruptions: new AbortController(),
  };
  for (const type of ["pointerdown", "keydown"])
    window.addEventListener(type, () => stopGlide(box), {
      capture: true,
      signal: glide.interruptions.signal,
    });
  const step = (time: number) => {
    if (!box.isConnected) {
      stopGlide(box);
      return;
    }
    const moved = box.scrollTop - glide.written;
    glide.from += moved;
    glide.to += moved;
    const progress = Math.min(1, Math.max(0, (time - glide.start) / GLIDE_MS));
    box.scrollTop = glide.from + (glide.to - glide.from) * (1 - (1 - progress) ** 3);
    glide.written = box.scrollTop;
    if (progress < 1) glide.frame = requestAnimationFrame(step);
    else stopGlide(box);
  };
  glide.frame = requestAnimationFrame(step);
  glides.set(box, glide);
}

/** Whether the reader asked for less motion: no glides, no smooth jumps. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Hands a wheel event over to the scroller. Pinch-zoom (`ctrlKey`) is left to the browser. */
export function passWheelTo(event: WheelEvent, box: HTMLElement): void {
  if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
  event.preventDefault();
  const copy = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaZ: event.deltaZ,
    deltaMode: event.deltaMode,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
  });
  if (!box.dispatchEvent(copy)) return;
  const unit =
    event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? box.clientHeight
        : 1;
  const delta = event.deltaY * unit;
  if (isPixelPrecise(event) || prefersReducedMotion()) {
    stopGlide(box);
    box.scrollBy({ top: delta });
  } else glideBy(box, delta);
}
