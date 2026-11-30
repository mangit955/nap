"use client";

import { type ComponentType, type ReactNode, type RefObject, useRef } from "react";
import { COMPUTER_BEATS, ComputerArt } from "./computer-art.tsx";
import { CHECKS_BEATS, ChecksArt, RepoArt, ReviewArt } from "./feature-art.tsx";
import { useArrivals } from "./use-arrivals.ts";
import { useBeats } from "./use-beats.ts";
import { revealProps, useReveal } from "./use-reveal.ts";
import "./features.css";

/**
 * What nap does, one row each: a plain heading that carries on into its claim, the rest of the
 * story, a link to how it works, and the product doing it. The pictures sit on the night
 * backdrop, as the hero's session does, and are one story told in order: a repository handed
 * over, a test caught and fixed, the app tried in a browser, a review answered.
 *
 * Each heading and its claim are written as a pair, by hand: the claim is the sentence the
 * heading needs, not whatever sentence happens to come first.
 */
const ROWS: readonly {
  id: string;
  title: string;
  claim: string;
  body: string;
  link: { label: string; href: string };
  Art: ComponentType<{ shown: number }>;
  /** When each of the picture's later beats arrives, after the row does (`use-beats.ts`). */
  beats: readonly number[];
}[] = [
  {
    id: "repo",
    title: "Hand it your repo. Come back to a pull request.",
    claim: "Connect GitHub and give nap a task.",
    body: "It clones the repo into its own sandbox, does the work, and runs your checks. Publish the result as a draft pull request, or have nap open it for you once the work is verified. Close the tab whenever you like.",
    link: { label: "Connect GitHub", href: "/sign-up" },
    Art: RepoArt,
    beats: [],
  },
  {
    id: "verification",
    title: "It checks its own work.",
    claim: "Your project's tests, typecheck and build decide when a change is done.",
    body: "When one fails, nap reads the error, fixes the code, and runs them again.",
    link: { label: "How verification works", href: "/docs/verification" },
    Art: ChecksArt,
    beats: CHECKS_BEATS,
  },
  {
    // Claims only what `docs/computer-use.md` records on the hosted deployment: the agent opening
    // its desktop to look at its work, an app test's screenshots and assertions, and a recording
    // served back that seeks.
    id: "computer",
    title: "It tries the app the way you would.",
    claim: "Nap opens what it built in a browser on its own desktop, and looks.",
    body: "Ask it to test the app and it writes down what should happen, clicks through to check each one, and marks it passed or failed. The run is recorded, so you can watch what it saw.",
    link: { label: "How app tests are judged", href: "/docs/verification" },
    Art: ComputerArt,
    beats: COMPUTER_BEATS,
  },
  {
    id: "review",
    title: "Review it like a teammate's work.",
    claim: "Review the pull request on GitHub the way you always do.",
    body: "When you want a change, comment /nap with what to do from the account you connected, and approve it in nap. It makes the fix and runs your checks, and the verified commit goes to the same pull request, by itself if you turned on publishing.",
    link: { label: "Try it on your repo", href: "/sign-up" },
    Art: ReviewArt,
    beats: [],
  },
];

export function Features() {
  return (
    <section id="product" aria-label="Product" className="lp-rows lp-container">
      {ROWS.map((row, index) => (
        <Row key={row.id} index={index} {...row} />
      ))}
    </section>
  );
}

/**
 * One row. It arrives as it is scrolled to, the words first and the picture a beat behind
 * (`landing.css`), and the picture's rows and panels then come in one after another
 * (`use-arrivals.ts`). It starts visible and is only hidden once something can bring it back
 * (`use-reveal.ts`), and the picture is told when it may play.
 */
function Row({
  id,
  index,
  title,
  claim,
  body,
  link,
  Art,
  beats,
}: (typeof ROWS)[number] & { index: number }) {
  const { ref, state } = useReveal<HTMLElement>();
  const art = useRef<HTMLDivElement>(null);
  const shown = useBeats(state, beats);
  useArrivals(art, state === "in" ? shown : 0, "hidden");
  return (
    <article
      ref={ref}
      className="lp-row"
      aria-labelledby={`${id}-title`}
      data-reveal={revealProps(state)["data-reveal"]}
    >
      <div className="lp-row-copy">
        <span className="lp-row-index" aria-hidden="true">
          {String(index + 1).padStart(2, "0")}
        </span>
        <h2 id={`${id}-title`}>
          {title} <span>{claim}</span>
        </h2>
        <p>{body}</p>
        <a href={link.href} className="lp-more">
          {link.label} <span aria-hidden="true">→</span>
        </a>
      </div>
      <RowArt ref={art}>
        <Art shown={shown} />
      </RowArt>
    </article>
  );
}

/** The backdrop a row's picture stands on. */
function RowArt({ ref, children }: { ref: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  return (
    <div ref={ref} className="lp-wall lp-row-art">
      {children}
    </div>
  );
}
