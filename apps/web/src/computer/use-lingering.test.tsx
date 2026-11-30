import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useLingering } from "./use-lingering.ts";

it("stays true for the given time after its value turns false, and no longer", () => {
  vi.useFakeTimers();
  try {
    const view = renderHook(({ value }) => useLingering(value, 1000), {
      initialProps: { value: false },
    });
    expect(view.result.current).toBe(false);
    view.rerender({ value: true });
    expect(view.result.current).toBe(true);
    view.rerender({ value: false });
    act(() => vi.advanceTimersByTime(999));
    expect(view.result.current).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(view.result.current).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("starts the wait again when its value comes back before the wait ends", () => {
  vi.useFakeTimers();
  try {
    const view = renderHook(({ value }) => useLingering(value, 1000), {
      initialProps: { value: true },
    });
    view.rerender({ value: false });
    act(() => vi.advanceTimersByTime(800));
    view.rerender({ value: true });
    view.rerender({ value: false });
    act(() => vi.advanceTimersByTime(800));
    expect(view.result.current).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
