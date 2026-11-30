import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWords } from "./use-words.ts";

const TEXT = "one two three four";

function Words({ active }: { active: boolean }) {
  return <output>{useWords(TEXT, 400, active)}</output>;
}
const text = () => screen.getByRole("status").textContent;
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("text arriving a word at a time", () => {
  it("is empty until it starts", () => {
    render(<Words active={false} />);
    advance(1000);
    expect(text()).toBe("");
  });

  it("lands whole words, in order, and is complete by its duration", () => {
    render(<Words active />);
    advance(120);
    expect(text()).toBe("one two");
    advance(120);
    expect(text()).toBe("one two three");
    advance(200);
    expect(text()).toBe(TEXT);
  });

  it("stops its clock when the text is in", () => {
    render(<Words active />);
    advance(1000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
