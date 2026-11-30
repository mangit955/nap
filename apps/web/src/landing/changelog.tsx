"use client";

import type { CSSProperties } from "react";
import { REPO_URL } from "./github-button.tsx";
import { revealProps, useReveal } from "./use-reveal.ts";

/**
 * The four most recent changes a builder would notice, each linked to the pull request that made it.
 *
 * Written by hand, not generated from git: a merge title is written for whoever reviews the code,
 * and most merges are not news to somebody deciding whether to build here. Nap has no changelog
 * page, so "everything new" is the repository's merged pull requests.
 */
const ENTRIES = [
  { date: "2026-11-21", title: "Choose the model and how hard it thinks, per turn", pr: 314 },
  { date: "2026-11-20", title: "Your message stays in view while the reply streams in", pr: 306 },
  { date: "2026-11-19", title: "Projects open from the sidebar without a page load", pr: 293 },
  { date: "2026-11-18", title: "Connected repos end in a reviewed draft pull request", pr: 288 },
] as const;

const DAY = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function Changelog() {
  // The entries arrive one after another as the list is reached (`landing.css`).
  const { ref, state } = useReveal<HTMLOListElement>();
  return (
    <section id="changelog" aria-labelledby="changelog-title" className="lp-section lp-container">
      <div className="lp-section-head">
        <h2 id="changelog-title" className="lp-heading">
          Changelog
        </h2>
        <a
          href={`${REPO_URL}/pulls?q=is%3Apr+is%3Amerged`}
          target="_blank"
          rel="noreferrer"
          className="lp-more"
        >
          See everything new <span aria-hidden="true">→</span>
        </a>
      </div>
      <ol ref={ref} className="lp-changelog" data-reveal={revealProps(state)["data-reveal"]}>
        {ENTRIES.map((entry, index) => (
          <li key={entry.pr} style={{ "--entry": index } as CSSProperties}>
            <a href={`${REPO_URL}/pull/${entry.pr}`} target="_blank" rel="noreferrer">
              <span className="lp-changelog-meta">
                <time dateTime={entry.date}>{DAY.format(new Date(entry.date))}</time> · #{entry.pr}
              </span>{" "}
              <span className="lp-changelog-title">{entry.title}</span>
              <span className="lp-changelog-arrow" aria-hidden="true">
                ↗
              </span>
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
