import { act, render, screen, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Benchmark, growDelay, landDelay, landedBy, MOTION } from "./benchmark.tsx";
import { TASKS } from "./benchmark-tasks.ts";
import { REPO_URL } from "./github-button.tsx";

/**
 * The section quotes a funded run (`benchmark-tasks.test.ts` holds its data to the report), so
 * these check what a reader is told, in every state the reveal can leave it: never hidden for
 * good, never a number other than the data's, and readable without the picture.
 */

type Callback = ConstructorParameters<typeof IntersectionObserver>[0];
let fire: Callback | undefined;
let original: typeof IntersectionObserver | undefined;

class FakeObserver {
  constructor(callback: Callback) {
    fire = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function reach() {
  act(() =>
    fire?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      undefined as unknown as IntersectionObserver,
    ),
  );
}

const wall = () => document.querySelector(".lp-bench-wall");
const scores = () =>
  [...document.querySelectorAll(".lp-bench-count")].map((count) => count.textContent);
const reducedMotion = (reduce: boolean) => {
  const real = window.matchMedia;
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...real(query),
    matches: reduce && query === "(prefers-reduced-motion: reduce)",
  }));
};

beforeEach(() => {
  fire = undefined;
  original = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  if (original !== undefined) globalThis.IntersectionObserver = original;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the benchmark section", () => {
  it("states the result, the tie and the fine print, and links the write-up", () => {
    render(<Benchmark />);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Measured against Codex");
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(
      "56 of 79 tasks, level with OpenAI’s Codex CLI.",
    );
    const fine = screen.getByText(/statistical tie/);
    expect(fine).toHaveTextContent(
      "nap 70.9%, Codex 67.1%. The 8 to 5 split on tasks only one of them passed is a statistical tie (p = 0.58). Self-run, not an official leaderboard entry.",
    );
    expect(screen.getByRole("link", { name: /read the write-up/i })).toHaveAttribute(
      "href",
      `${REPO_URL}/blob/main/docs/napbench-terminal-bench-compare.md`,
    );
  });

  it("gives a screen reader the scores and groups as text, and every bar's task", () => {
    render(<Benchmark />);
    const chart = screen.getByRole("figure", { name: /terminal-bench 2\.1/i });
    expect(
      within(chart).getByText(
        "nap passed 56 of 79 tasks, Codex CLI passed 53 of 79 tasks. 48 both passed, 8 only nap, 5 only Codex, 18 neither.",
      ),
    ).toBeInTheDocument();
    for (const label of ["nap, task by task", "Codex CLI, task by task"]) {
      const bars = within(within(chart).getByRole("list", { name: label })).getAllByRole(
        "listitem",
      );
      expect(bars, label).toHaveLength(TASKS.length);
    }
    const nap = within(screen.getByRole("list", { name: "nap, task by task" }));
    expect(nap.getByText("caffe-cifar-10: passed")).toBeInTheDocument();
    const codex = within(screen.getByRole("list", { name: "Codex CLI, task by task" }));
    expect(codex.getByText("caffe-cifar-10: failed")).toBeInTheDocument();
  });

  it("is drawn finished when nothing will play the reveal", () => {
    reducedMotion(true);
    render(<Benchmark />);
    expect(wall()).not.toHaveAttribute("data-reveal");
    expect(scores()).toEqual(["56", "53"]);
  });

  it("waits at zero, then counts each score up as its passes land, without rendering a frame", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    reducedMotion(false);
    let commits = 0;
    render(
      <Profiler id="benchmark" onRender={() => commits++}>
        <Benchmark />
      </Profiler>,
    );
    expect(wall()).toHaveAttribute("data-reveal", "pending");
    expect(scores()).toEqual(["0", "0"]);

    reach();
    expect(wall()).toHaveAttribute("data-reveal", "in");
    const settled = commits;
    act(() => vi.advanceTimersByTime(landDelay(10, 0)));
    const [nap = "", codex = ""] = scores();
    expect(Number(nap)).toBeGreaterThan(0);
    expect(Number(nap)).toBeLessThan(56);
    expect(Number(codex)).toBeLessThan(Number(nap));
    act(() => vi.advanceTimersByTime(5000));
    expect(scores()).toEqual(["56", "53"]);
    // Some 150 frames went by, flushed by `act`, and both scores climbed through every value
    // with no commit.
    expect(commits).toBe(settled);
  });

  it("shows the final scores at once when reduced motion is turned on mid-reveal", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    // One query object that can change under the page, as the operating system's setting does.
    const listeners = new Set<() => void>();
    const query = {
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    };
    vi.spyOn(window, "matchMedia").mockReturnValue(query as unknown as MediaQueryList);
    render(<Benchmark />);
    reach();
    vi.advanceTimersByTime(landDelay(10, 0));
    expect(scores()).not.toEqual(["56", "53"]);

    query.matches = true;
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(wall()).not.toHaveAttribute("data-reveal");
    expect(scores()).toEqual(["56", "53"]);
    vi.advanceTimersByTime(5000);
    expect(scores()).toEqual(["56", "53"]);
  });
});

describe("the reveal's timing", () => {
  it("grows the bars left to right, Codex's row a step behind nap's", () => {
    for (let index = 1; index < TASKS.length; index++)
      expect(growDelay(index, 0)).toBeGreaterThan(growDelay(index - 1, 0));
    expect(growDelay(0, 1) - growDelay(0, 0)).toBe(MOTION.rowLagMs);
  });

  it("counts a pass only once its bar has landed, and every pass by the end", () => {
    expect([landedBy(0, 0), landedBy(1, 0)]).toEqual([0, 0]);
    expect(landedBy(0, landDelay(0, 0) - 1)).toBe(0);
    expect(landedBy(0, landDelay(0, 0))).toBe(1);
    const end = landDelay(TASKS.length - 1, 1);
    expect([landedBy(0, end), landedBy(1, end)]).toEqual([56, 53]);
  });

  it("hands the stylesheet the same times the counters use", () => {
    render(<Benchmark />);
    const [first] = screen.getAllByRole("listitem");
    expect(first?.style.getPropertyValue("--delay")).toBe(`${growDelay(0, 0)}ms`);
    expect(first?.style.getPropertyValue("--land")).toBe(`${landDelay(0, 0)}ms`);
  });
});
