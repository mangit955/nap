import type { KeyboardEvent } from "react";

const MOVES = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

/**
 * The arrow, Home and End keys of a popup menu: focus moves through its enabled buttons and wraps
 * at both ends. Any other key is left alone.
 */
export function moveMenuFocus(event: KeyboardEvent<HTMLElement>): void {
  if (!MOVES.has(event.key)) return;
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
}
