"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";
import type { authClient } from "../auth/client.ts";

/** Who is signed in, as the session check answered. */
export type FrameUser = NonNullable<ReturnType<typeof authClient.useSession>["data"]>["user"];

/**
 * What the shared frame lends the page drawn inside it. The frame outlives the page (see
 * `AppFrame`), so anything a page puts into the frame's own markup goes through here rather
 * than through props the page would hand it on every render.
 */
export type AppFrameValue = {
  user: FrameUser;
  /** Opens the API-key panel, the same one the sidebar's account menu opens. */
  openKeyPanel: () => void;
  /**
   * Where a page draws controls that sit over the content's top right without scrolling with it:
   * a child of the frame, beside the content rather than inside it. `null` until mounted.
   */
  overlay: HTMLElement | null;
  /** The content area, for a page that measures it. `null` until mounted. */
  content: HTMLElement | null;
  /** How the page's details card is showing, which the frame's styles read. */
  setDetailsCard: (card: "inline" | "popover" | undefined) => void;
  /** Hands the sidebar's New session press to the page; returns its release. */
  claimNewSession: (handler: () => void) => () => void;
};

export const AppFrameContext = createContext<AppFrameValue | null>(null);

/** The frame this page is drawn in. Every page under the `(app)` layout has one. */
export function useAppFrame(): AppFrameValue {
  const frame = useContext(AppFrameContext);
  if (frame === null) throw new Error("useAppFrame needs an AppFrame above it");
  return frame;
}

/**
 * Makes the sidebar's New session press this page's to answer while it is mounted. One caller
 * today, the dashboard, whose reset needs its own state — the frame cannot reach the composer.
 * With nobody holding it, the press goes to the dashboard. The latest `handler` is the one
 * called, so a caller can pass a fresh closure every render.
 */
export function useNewSessionPress(handler: () => void): void {
  const { claimNewSession } = useAppFrame();
  const latest = useRef(handler);
  // After the commit rather than during render, so a render React throws away leaves no handler
  // (as `useCommands` does).
  useLayoutEffect(() => {
    latest.current = handler;
  });
  useEffect(() => claimNewSession(() => latest.current()), [claimNewSession]);
}
