"use client";

import { type CSSProperties, useLayoutEffect, useRef } from "react";
import { MODEL, P_VALUE, TASKS, type Task } from "./benchmark-tasks.ts";
import { REPO_URL } from "./github-button.tsx";
import { revealAttribute, useReveal } from "./use-reveal.ts";
import "./benchmark.css";

const WRITE_UP = `${REPO_URL}/blob/main/docs/napbench-terminal-bench-compare.md`;

const AGENTS = [
  { key: "nap", name: "nap", passed: (task: Task) => task[1] },
  { key: "codex", name: "Codex CLI", passed: (task: Task) => task[2] },
] as const;
type Agent = (typeof AGENTS)[number];

/** The four groups the bars stand in, in the order `TASKS` lists them, so the tie shows. */
const GROUPS = [
  { label: "Both passed", spoken: "both passed", nap: true, codex: true },
  { label: "Only nap", spoken: "only nap", nap: true, codex: false },
  { label: "Only Codex", spoken: "only Codex", nap: false, codex: true },
  { label: "Neither", spoken: "neither", nap: false, codex: false },
].map((group) => {
  const first = TASKS.findIndex(([, nap, codex]) => nap === group.nap && codex === group.codex);
  const count = TASKS.filter(([, nap, codex]) => nap === group.nap && codex === group.codex).length;
  return { ...group, first, count };
});
const groupOf = (index: number) => GROUPS.findLastIndex((group) => group.first <= index);
const countOf = (label: string) => GROUPS.find((group) => group.label === label)?.count;

const score = (agent: Agent) => TASKS.filter(agent.passed).length;
const percent = (agent: Agent) => ((score(agent) / TASKS.length) * 100).toFixed(1);
const [NAP, CODEX] = AGENTS;

/**
 * The reveal, played once when the chart is reached (`use-reveal.ts`). Every bar grows from the
 * baseline in a wave, left to right, pausing a beat at each group's edge; Codex's row trails
 * nap's a little, so the eye reads one row and then the other. A passed bar takes its colour as
 * it lands, and each score counts that moment, so the number and the bars rise together. A
 * group's label follows once its last bar is down.
 *
 * The stylesheet plays it: these times reach it as custom properties, and the counters read the
 * same function, so the two cannot drift apart.
 */
export const MOTION = {
  /** The panel starts arriving at 0 (`benchmark.css`); the bars start once it has mostly. */
  startMs: 260,
  staggerMs: 14,
  groupPauseMs: 70,
  rowLagMs: 90,
  growMs: 560,
  /** How far into its growth a bar has landed, near enough, on the page's ease: past 90%. */
  landsAt: 0.5,
} as const;

/** When the bar for `index` in `row` starts growing, in ms after the reveal. */
export function growDelay(index: number, row: number): number {
  return (
    MOTION.startMs +
    index * MOTION.staggerMs +
    groupOf(index) * MOTION.groupPauseMs +
    row * MOTION.rowLagMs
  );
}

/** When that bar has landed and, if it passed, takes its colour. */
export function landDelay(index: number, row: number): number {
  return growDelay(index, row) + MOTION.growMs * MOTION.landsAt;
}

/** How many of a row's passes have landed `elapsed` ms into the reveal. */
export function landedBy(row: number, elapsed: number): number {
  const agent = AGENTS[row];
  if (agent === undefined) return 0;
  return TASKS.filter((task, index) => agent.passed(task) && landDelay(index, row) <= elapsed)
    .length;
}

/** The grid column a task's bar sits in: one gap column passed for every group begun. */
const columnOf = (index: number) => index + 1 + groupOf(index);
const COLUMNS = GROUPS.map((group) => `repeat(${group.count}, minmax(0, 1fr))`).join(" 10px ");

/**
 * Nap against Codex CLI on the Terminal-Bench 2.1 compare set: one bar a task, lit where the
 * hidden tests passed, grouped both, only nap, only Codex, neither, so the tie shows. Every number
 * on it is counted from `benchmark-tasks.ts`, which a test holds to the report.
 */
export function Benchmark() {
  const { ref, state } = useReveal<HTMLDivElement>();
  const counters = useRef<(HTMLElement | null)[]>([]);

  // The scores count up as their passes land. Written straight to the two numbers rather than
  // through state: a React render a frame for two digits is what this replaced.
  useLayoutEffect(() => {
    if (state !== "in") return;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const start = performance.now();
    let frame = 0;
    const show = (elapsed: number) => {
      let done = true;
      AGENTS.forEach((agent, row) => {
        const counter = counters.current[row];
        const landed = landedBy(row, elapsed);
        if (counter && counter.textContent !== String(landed)) counter.textContent = String(landed);
        if (landed < score(agent)) done = false;
      });
      return done;
    };
    const tick = (now: number) => {
      if (!show(now - start)) frame = requestAnimationFrame(tick);
    };
    // Turning reduced motion on mid-reveal ends it where it would have finished, as the bars do.
    const still = (event: { matches: boolean }) => {
      if (!event.matches) return;
      cancelAnimationFrame(frame);
      show(Number.POSITIVE_INFINITY);
    };
    frame = requestAnimationFrame(tick);
    motion?.addEventListener?.("change", still);
    return () => {
      cancelAnimationFrame(frame);
      motion?.removeEventListener?.("change", still);
    };
  }, [state]);

  return (
    <section id="benchmark" aria-labelledby="benchmark-title" className="lp-section lp-container">
      <div className="lp-section-head">
        <h2 id="benchmark-title" className="lp-heading">
          Measured against Codex
        </h2>
        <a href={WRITE_UP} target="_blank" rel="noreferrer" className="lp-more">
          Read the write-up <span aria-hidden="true">→</span>
        </a>
      </div>

      <div
        ref={ref}
        className="lp-wall lp-bench-wall"
        data-reveal={revealAttribute(state)}
        style={{ "--bench-grow": `${MOTION.growMs}ms` } as CSSProperties}
      >
        <figure className="lp-panel lp-bench-panel" aria-labelledby="benchmark-caption">
          <figcaption id="benchmark-caption" className="lp-panel-head">
            <span className="lp-window-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            Terminal-Bench 2.1
            <span className="lp-panel-aside">
              {MODEL} · {TASKS.length} tasks · one trial each
            </span>
          </figcaption>
          <div className="lp-bench-body" style={{ "--bench-columns": COLUMNS } as CSSProperties}>
            <p className="sr-only">
              {AGENTS.map(
                (agent) => `${agent.name} passed ${score(agent)} of ${TASKS.length} tasks`,
              ).join(", ")}
              . {GROUPS.map((group) => `${group.count} ${group.spoken}`).join(", ")}.
            </p>
            {AGENTS.map((agent, row) => (
              <div key={agent.key} className="lp-bench-agent" data-agent={agent.key}>
                <div className="lp-bench-who" aria-hidden="true">
                  <span className="lp-bench-name">{agent.name}</span>
                  <span className="lp-bench-score">
                    <span
                      ref={(element) => {
                        counters.current[row] = element;
                      }}
                      className="lp-bench-count"
                    >
                      {state === "idle" ? score(agent) : 0}
                    </span>
                    <small> / {TASKS.length}</small>
                  </span>
                </div>
                <ol className="lp-bench-bars" aria-label={`${agent.name}, task by task`}>
                  {TASKS.map((task, index) => {
                    const verdict = `${task[0]}: ${agent.passed(task) ? "passed" : "failed"}`;
                    return (
                      <li
                        key={task[0]}
                        title={verdict}
                        data-group-start={
                          index > 0 && groupOf(index) !== groupOf(index - 1) ? "" : undefined
                        }
                        data-passed={agent.passed(task) ? "" : undefined}
                        style={
                          {
                            "--column": columnOf(index),
                            "--delay": `${growDelay(index, row)}ms`,
                            "--land": `${landDelay(index, row)}ms`,
                          } as CSSProperties
                        }
                      >
                        <span className="sr-only">{verdict}</span>
                      </li>
                    );
                  })}
                </ol>
              </div>
            ))}
            <div className="lp-bench-groups" aria-hidden="true">
              {GROUPS.map((group) => (
                <span
                  key={group.label}
                  style={
                    {
                      gridColumn: `${columnOf(group.first)} / span ${group.count}`,
                      "--delay": `${landDelay(group.first + group.count - 1, AGENTS.length - 1)}ms`,
                    } as CSSProperties
                  }
                >
                  <b>{group.count}</b>
                  <em>{group.label}</em>
                </span>
              ))}
            </div>
          </div>
        </figure>
      </div>

      <div className="lp-bench-foot">
        <h3>
          {score(NAP)} of {TASKS.length} tasks, level with OpenAI&rsquo;s Codex CLI.{" "}
          <span>Same model, same tasks, and every run is public.</span>
        </h3>
        <p>
          nap {percent(NAP)}%, Codex {percent(CODEX)}%. The {countOf("Only nap")} to{" "}
          {countOf("Only Codex")} split on tasks only one of them passed is a statistical tie (p ={" "}
          {P_VALUE.toFixed(2)}). Self-run, not an official leaderboard entry.
        </p>
      </div>
    </section>
  );
}
