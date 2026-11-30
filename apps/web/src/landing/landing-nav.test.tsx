import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LandingNav } from "./landing-nav.tsx";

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
