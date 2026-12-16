import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { moveMenuFocus } from "./menu-keys.ts";

afterEach(cleanup);

function Menu({ handled }: { handled: string[] }) {
  return (
    <div
      role="menu"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (moveMenuFocus(event)) handled.push(event.key);
      }}
    >
      <button type="button">One</button>
      <button type="button" disabled>
        Off
      </button>
      <button type="button">Two</button>
      <button type="button">Three</button>
    </div>
  );
}

describe("moveMenuFocus", () => {
  it("moves through enabled items, wraps at both ends, and jumps with Home and End", () => {
    const handled: string[] = [];
    render(<Menu handled={handled} />);
    const menu = screen.getByRole("menu");
    const [one, two, three] = ["One", "Two", "Three"].map((name) =>
      screen.getByRole("button", { name }),
    );

    one?.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(two);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(one);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(three);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(one);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(three);
    expect(handled).toEqual(["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End"]);
  });

  it("starts from the first item when focus is on the menu itself", () => {
    render(<Menu handled={[]} />);
    const menu = screen.getByRole("menu");
    menu.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "One" }));
  });

  it("leaves every other key alone and does not cancel it", () => {
    const handled: string[] = [];
    render(<Menu handled={handled} />);
    const menu = screen.getByRole("menu");
    expect(fireEvent.keyDown(menu, { key: "a" })).toBe(true);
    expect(fireEvent.keyDown(menu, { key: "ArrowDown" })).toBe(false);
    expect(handled).toEqual(["ArrowDown"]);
  });
});
