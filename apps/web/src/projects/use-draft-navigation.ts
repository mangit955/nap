"use client";

import { useEffect, useRef } from "react";

const follow = (href: string) => window.location.assign(href);

/**
 * How long a link waits on the draft before giving up and saying so. An IndexedDB write takes
 * milliseconds; one that has not finished by now is stuck, and an unbounded wait cancels every
 * later click with nothing on screen to explain why the link did nothing.
 */
export const SAVE_DEADLINE_MS = 3000;

function withinDeadline(work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Draft save timed out.")), SAVE_DEADLINE_MS);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * A document navigation must wait for IndexedDB; unload cannot finish an async save. `save` is
 * asked at the moment of the click, and returning nothing lets the browser follow the link
 * itself: only the composer knows whether storage already holds what leaving would leave behind.
 *
 * A `next/link` click is not a document navigation: the page stays alive, so the save started at
 * the click finishes on its own and the link is not held for it. The save is started in the
 * capture phase because `<Link>` cancels the click in React's handler, before any bubbling
 * listener on the document could see it; whether to hold the click is decided after every
 * handler has run, from whether one of them took the navigation over.
 */
export function useDraftNavigation(
  save: (() => Promise<void> | undefined) | undefined,
  onError: () => void,
  navigate: (href: string) => void = follow,
) {
  const latest = useRef({ save, onError, navigate });
  latest.current = { save, onError, navigate };
  useEffect(() => {
    let active = true;
    let leaving = false;
    /** The save this click started, and where the click was going. */
    let started: { event: MouseEvent; pending: Promise<void>; href: string } | undefined;
    const report = () => {
      if (active) latest.current.onError();
    };
    const capture = (event: MouseEvent) => {
      started = undefined;
      const save = latest.current.save;
      if (
        !save ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      )
        return;
      const anchor = event.target.closest("a[href]");
      if (
        !(anchor instanceof HTMLAnchorElement) ||
        anchor.hasAttribute("download") ||
        (anchor.target && anchor.target !== "_self")
      )
        return;
      const destination = new URL(anchor.href, window.location.href);
      if (
        destination.origin !== window.location.origin ||
        !["http:", "https:"].includes(destination.protocol) ||
        (destination.pathname === window.location.pathname &&
          destination.search === window.location.search &&
          destination.hash)
      )
        return;
      if (leaving) {
        event.preventDefault();
        return;
      }
      const pending = save();
      if (pending) started = { event, pending: withinDeadline(pending), href: destination.href };
    };
    const bubble = (event: MouseEvent) => {
      const click = started;
      if (click?.event !== event) return;
      started = undefined;
      // A handler took the navigation over (`<Link>`, a pushState switch): the page survives it,
      // so the save is left to finish, and only a failure is said out loud.
      if (event.defaultPrevented) {
        void click.pending.catch(report);
        return;
      }
      event.preventDefault();
      leaving = true;
      void click.pending.then(
        () => {
          if (active) latest.current.navigate(click.href);
        },
        () => {
          leaving = false;
          report();
        },
      );
    };
    document.addEventListener("click", capture, true);
    // On the window, so it runs after React's own listener on the document root.
    window.addEventListener("click", bubble);
    return () => {
      active = false;
      document.removeEventListener("click", capture, true);
      window.removeEventListener("click", bubble);
    };
  }, []);
}
