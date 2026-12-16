import type { KeyboardEvent } from "react";

const MOVES = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

/**
 * The arrow, Home and End keys of a popup menu: focus moves through its enabled buttons and wraps
 * at both ends. Returns whether the key was one of those, so the caller handles any other.
 */
export function moveMenuFocus(event: KeyboardEvent<HTMLElement>): boolean {
  if (!MOVES.has(event.key)) return false;
  event.preventDefault();
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
  );
  const index =
    document.activeElement instanceof HTMLButtonElement
      ? items.indexOf(document.activeElement)
      : -1;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
  return true;
}
