import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HERO_SETTLED_MS, LandingNav } from "./landing-nav.tsx";

/**
 * The phone menu is a `<details>`, which exposes the `group` role; its `<summary>` maps to no role
 * in this ARIA implementation (docs/gotchas/web.md), so the toggle is found inside the group by
 * its name.
 */
function openMenu() {
  render(<LandingNav auth="signed-out" />);
  const menu = screen.getByRole("group");
  const toggle = within(menu).getByText("Menu").closest("summary");
  if (!toggle) throw new Error("the menu has no toggle");
  fireEvent.click(toggle);
  expect(menu).toHaveAttribute("open");
  return { menu, toggle };
}

describe("the front page's phone menu", () => {
  it("closes on Escape and hands focus back to the toggle", () => {
    const { menu, toggle } = openMenu();
    const link = within(menu).getByRole("link", { name: "Changelog" });
    link.focus();

    fireEvent.keyDown(link, { key: "Escape" });

    expect(menu).not.toHaveAttribute("open");
    expect(toggle).toHaveFocus();
  });

  it("puts focus on the toggle when Escape is pressed with nothing focused", () => {
    // Safari does not focus a clicked summary, so a menu opened by a pointer leaves focus on body.
    const { menu, toggle } = openMenu();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(menu).not.toHaveAttribute("open");
    expect(toggle).toHaveFocus();
  });

  it("leaves focus where it is when Escape is pressed after tabbing past the menu", () => {
    const { menu } = openMenu();
    const getStarted = screen.getByRole("link", { name: "Get started" });
    getStarted.focus();

    fireEvent.keyDown(getStarted, { key: "Escape" });

    expect(menu).not.toHaveAttribute("open");
    expect(getStarted).toHaveFocus();
  });

  it("closes when a pointer goes down outside it", () => {
    const { menu } = openMenu();

    fireEvent.pointerDown(screen.getByRole("link", { name: "Get started" }));

    expect(menu).not.toHaveAttribute("open");
  });

  it("stays open when a pointer goes down inside it", () => {
    const { menu } = openMenu();

    fireEvent.pointerDown(within(menu).getByRole("navigation", { name: "Mobile front page" }));

    expect(menu).toHaveAttribute("open");
  });

  it("leaves other keys and a closed menu alone", () => {
    const { menu, toggle } = openMenu();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(menu).toHaveAttribute("open");

    fireEvent.click(toggle);
    const before = document.activeElement;
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(before);
  });
});

describe("the front page's bar, as the page moves", () => {
  type Callback = ConstructorParameters<typeof IntersectionObserver>[0];
  let fire: Callback | undefined;
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("names the section in view in full ink, and no section over the hero", () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: Callback) {
          fire = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const product = Object.assign(document.createElement("section"), { id: "product" });
    const benchmark = Object.assign(document.createElement("section"), { id: "benchmark" });
    const changelog = Object.assign(document.createElement("section"), { id: "changelog" });
    document.body.append(product, benchmark, changelog);
    render(<LandingNav auth="signed-out" />);
    const nav = within(screen.getByRole("navigation", { name: "Front page" }));
    const current = () =>
      nav.queryAllByRole("link").filter((link) => link.getAttribute("aria-current") === "location");
    const cross = (target: Element, isIntersecting: boolean) =>
      act(() =>
        fire?.(
          [{ target, isIntersecting } as IntersectionObserverEntry],
          undefined as unknown as IntersectionObserver,
        ),
      );
    expect(current()).toEqual([]);
    cross(product, true);
    expect(current().map((link) => link.textContent)).toEqual(["Product"]);
    cross(product, false);
    cross(benchmark, true);
    expect(current().map((link) => link.textContent)).toEqual(["Benchmark"]);
    cross(benchmark, false);
    cross(changelog, true);
    expect(current().map((link) => link.textContent)).toEqual(["Changelog"]);
    cross(changelog, false);
    expect(current()).toEqual([]);
  });

  const motion = (reduce: boolean) =>
    vi
      .spyOn(window, "matchMedia")
      .mockImplementation(
        (query) => ({ matches: reduce && query.includes("reduce") }) as MediaQueryList,
      );
  const mark = () => screen.getByRole("link", { name: /nap/i, hidden: true });

  it("has the mark look round once, after the hero has settled", () => {
    vi.useFakeTimers();
    motion(false);
    render(<LandingNav auth="signed-out" />);
    expect(mark()).not.toHaveAttribute("data-glance");
    act(() => {
      vi.advanceTimersByTime(HERO_SETTLED_MS);
    });
    expect(mark()).toHaveAttribute("data-glance");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(mark()).not.toHaveAttribute("data-glance");
  });

  it("leaves the mark asleep for a reader who asked for no motion", () => {
    vi.useFakeTimers();
    motion(true);
    render(<LandingNav auth="signed-out" />);
    act(() => {
      vi.advanceTimersByTime(HERO_SETTLED_MS * 2);
    });
    expect(mark()).not.toHaveAttribute("data-glance");
  });
});
