import { describe, expect, it } from "vitest";
import { type DesktopAction, desktopRunBudgetMs, isDesktopInput } from "./sandbox-desktop.ts";

describe("isDesktopInput", () => {
  it("counts only what changes the machine as input", () => {
    const looks: DesktopAction[] = [
      { action: "screenshot" },
      { action: "cursor_position" },
      { action: "read_dom" },
      { action: "console" },
      { action: "wait", duration: 1 },
      { action: "zoom", region: [0, 0, 10, 10] },
    ];
    const input: DesktopAction[] = [
      { action: "left_click", coordinate: [1, 1] },
      { action: "mouse_move", coordinate: [1, 1] },
      { action: "key", text: "Return" },
      { action: "type", text: "x" },
      { action: "scroll", scroll_direction: "down", scroll_amount: 1 },
      { action: "left_mouse_down" },
      { action: "hold_key", text: "a", duration: 1 },
    ];
    expect(looks.filter(isDesktopInput)).toEqual([]);
    expect(input.every(isDesktopInput)).toBe(true);
  });
});

describe("desktopRunBudgetMs", () => {
  it("allows each action its own worst case on top of the round trip", () => {
    expect(desktopRunBudgetMs([])).toBe(20_000);
    expect(desktopRunBudgetMs([{ action: "left_click", coordinate: [1, 1] }])).toBe(30_000);
    expect(desktopRunBudgetMs([{ action: "wait", duration: 30 }])).toBe(60_000);
    expect(desktopRunBudgetMs([{ action: "type", text: "x".repeat(10_000) }])).toBe(50_000);
  });

  it("never allows more than five minutes", () => {
    const waits = Array.from({ length: 32 }, () => ({ action: "wait" as const, duration: 30 }));
    expect(desktopRunBudgetMs(waits)).toBe(300_000);
  });
});
