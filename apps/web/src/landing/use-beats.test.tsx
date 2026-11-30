import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBeats } from "./use-beats.ts";
import type { RevealState } from "./use-reveal.ts";

const BEATS = [1000, 2500] as const;

function Beats({ state }: { state: RevealState }) {
  return <output>{useBeats(state, BEATS)}</output>;
}
const shown = () => Number(screen.getByRole("status").textContent);
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a row picture's beats", () => {
  it("shows the finished picture before anything has armed it: the server, no script, reduced motion", () => {
    render(<Beats state="idle" />);
    expect(shown()).toBe(3);
    advance(10_000);
    expect(shown()).toBe(3);
  });

  it("holds the first beat while the row waits, hidden, to be scrolled to", () => {
    render(<Beats state="pending" />);
    advance(10_000);
    expect(shown()).toBe(1);
  });

  it("plays each later beat at its time once the row arrives", () => {
    const view = render(<Beats state="pending" />);
    view.rerender(<Beats state="in" />);
    expect(shown()).toBe(1);
    advance(999);
    expect(shown()).toBe(1);
    advance(1);
    expect(shown()).toBe(2);
    advance(1500);
    expect(shown()).toBe(3);
  });

  it("jumps to the end when reduced motion puts the row back to idle mid-play", () => {
    const view = render(<Beats state="in" />);
    advance(1000);
    view.rerender(<Beats state="idle" />);
    expect(shown()).toBe(3);
  });

  it("leaves no clock running once it is gone", () => {
    const view = render(<Beats state="in" />);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
