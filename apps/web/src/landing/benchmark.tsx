"use client";

import { type CSSProperties, useEffect, useState } from "react";
import { TASKS } from "./benchmark-tasks.ts";
import { REPO_URL } from "./github-button.tsx";
import { revealAttribute, useReveal } from "./use-reveal.ts";
import "./benchmark.css";

const WRITE_UP = `${REPO_URL}/blob/main/docs/napbench-terminal-bench-compare.md`;
const STEP_MS = 18;
const GROUPS = [
  { label: "Both passed", count: 48 },
  { label: "Only nap", count: 8 },
  { label: "Only Codex", count: 5 },
  { label: "Neither", count: 18 },
] as const;
/** The first task of every group after the first, where the bars leave a gap. */
const GROUP_STARTS = new Set(
  GROUPS.slice(0, -1).map((_, i) => GROUPS.slice(0, i + 1).reduce((n, g) => n + g.count, 0)),
);
/** The grid column a task's bar sits in: one gap column passed for every group begun. */
function columnOf(index: number): number {
  return index + 1 + [...GROUP_STARTS].filter((start) => start <= index).length;
}
const AGENTS = [
  { key: "nap", name: "nap", pick: (t: (typeof TASKS)[number]) => t[1] },
  { key: "codex", name: "Codex CLI", pick: (t: (typeof TASKS)[number]) => t[2] },
] as const;

/** How many of an agent's passes have lit by `lit` tasks. */
function passedWithin(agent: (typeof AGENTS)[number], lit: number): number {
  return TASKS.slice(0, lit).filter(agent.pick).length;
}

/**
 * Nap against Codex CLI on the Terminal-Bench 2.1 compare set: one bar a task, lit where the
 * hidden tests passed, in the order both, only nap, only Codex, neither, so the tie shows.
 */
export function Benchmark() {
  const { ref, state } = useReveal<HTMLDivElement>();
  const [lit, setLit] = useState(TASKS.length);
  useEffect(() => {
    if (state === "pending") setLit(0);
    if (state !== "in") return;
    const start = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const next = Math.min(TASKS.length, Math.floor((now - start - 200) / STEP_MS) + 1);
      setLit(Math.max(0, next));
      if (next < TASKS.length) frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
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

      <div ref={ref} className="lp-wall lp-bench-wall" data-reveal={revealAttribute(state)}>
        <div className="lp-panel lp-bench-panel">
          <div className="lp-panel-head">
            <span className="lp-window-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            Terminal-Bench 2.1
            <span className="lp-panel-aside">openai/gpt-6-luna · 79 tasks · one trial each</span>
          </div>
          <div className="lp-bench-body">
            {AGENTS.map((agent) => (
              <div key={agent.key} className="lp-bench-agent" data-agent={agent.key}>
                <div className="lp-bench-who">
                  <span className="lp-bench-name">{agent.name}</span>
                  <span className="lp-bench-score">
                    {passedWithin(agent, lit)}
                    <small> / 79</small>
                  </span>
                </div>
                <ol className="lp-bench-bars" aria-label={`${agent.name}: each task`}>
                  {TASKS.map((task, index) => (
                    <li
                      key={task[0]}
                      data-group-start={GROUP_STARTS.has(index) ? "" : undefined}
                      title={`${task[0]}: ${agent.pick(task) ? "passed" : "failed"}`}
                      data-passed={agent.pick(task) && index < lit ? "" : undefined}
                      style={{ "--i": index, "--column": columnOf(index) } as CSSProperties}
                    />
                  ))}
                </ol>
              </div>
            ))}
            <div className="lp-bench-groups" aria-hidden="true">
              {GROUPS.map((group) => (
                <span key={group.label}>
                  <b>{group.count}</b>
                  <em>{group.label}</em>
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="lp-bench-foot">
        <h3>
          56 of 79 tasks, level with OpenAI&rsquo;s Codex CLI.{" "}
          <span>Same model, same tasks, and every run is public.</span>
        </h3>
        <p>
          nap 70.9%, Codex 67.1%. The 8 to 5 split on tasks only one of them passed is a statistical
          tie (p = 0.58). Self-run, not an official leaderboard entry.
        </p>
      </div>
    </section>
  );
}
