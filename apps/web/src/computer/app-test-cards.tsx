"use client";

import { appTestTarget } from "@nap/shared/app-testing";
import type { StoredEvent } from "@nap/shared/ports/event-store";
import { MonitorPlay, Play } from "lucide-react";
import { use, useId } from "react";
import { CHAT_LANE } from "../chat/chat-lane.ts";
import type { TurnSubmission } from "../chat/use-turn-submission.ts";
import { type AppTestState, appTestRepairPrompt } from "./app-test-state.ts";
import { ComputerNavigation } from "./navigation.tsx";
import { RecordingNavigation } from "./recording-navigation.tsx";
import { AssertionMark, clock, TestCounts } from "./test-result-parts.tsx";

/** The card's one action, in the accent: "Test the app" on the offer and "Fix it" on a failed result. */
const ACCENT_BUTTON =
  "h-6 shrink-0 rounded-md bg-accent px-2.5 font-medium text-white text-xs transition-colors enabled:cursor-pointer enabled:hover:bg-accent/90 disabled:bg-hover disabled:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export function AppTestCards({
  events,
  running,
  testPhase = "idle",
  images,
  onTest,
}: {
  events: readonly StoredEvent[];
  running: boolean;
  testPhase?: TurnSubmission["testPhase"];
  /** Whether the model a test would run on can see the screenshots it is made of. */
  images: boolean;
  onTest?: ((jobId: string) => void) | undefined;
}) {
  const openComputer = use(ComputerNavigation);
  const line = useId();
  const target = appTestTarget(events);
  const reason = running
    ? "Wait for the current turn to finish."
    : !images
      ? "Choose a model that can view images."
      : !onTest
        ? "Computer tests are unavailable."
        : null;
  if (!target) return null;
  const progress =
    testPhase === "starting"
      ? "Starting app test…"
      : testPhase === "running"
        ? "Testing the app…"
        : null;
  return (
    <div className={`${CHAT_LANE} pb-4`}>
      {/*
        One line in the changed-files card's style: an offer, not a result. It keeps one shape in
        every state. The sentence says why a test cannot run, and the button stays in place,
        disabled, so the action is still there to find. The sentence is `ink-2`, not `muted`:
        muted text at this size sits under 4.5:1 on the workspace's field colour.

        The button's description points at a span, never at the status paragraph: a described-by
        element's own `aria-label` is read instead of its text, so the button would be described
        as "App test progress".
      */}
      <section
        aria-label="Test the app"
        className="surface-rim flex items-center gap-2.5 rounded-lg bg-field py-2 pr-2 pl-3"
      >
        <MonitorPlay aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
        {progress ? (
          <p
            role="status"
            aria-label="App test progress"
            className="min-w-0 flex-1 text-ink-2 text-xs"
          >
            <span id={line}>
              {progress} The plan, computer actions and results will appear in this conversation.
            </span>
          </p>
        ) : (
          <p className="min-w-0 flex-1 text-ink-2 text-xs">
            <span id={line}>
              {reason ?? "Let Nap try the most important flow in its computer."}
            </span>
          </p>
        )}
        <button
          type="button"
          aria-describedby={line}
          disabled={reason !== null || progress !== null}
          onClick={() => {
            openComputer?.(null);
            onTest?.(target.jobId);
          }}
          className={ACCENT_BUTTON}
        >
          Test the app
        </button>
      </section>
    </div>
  );
}

export function AppTestResult({
  test,
  running,
  onFix,
}: {
  test: AppTestState;
  running: boolean;
  /** Sends the repair prompt, naming this test so the job it opens keeps the test's goal. */
  onFix?: ((message: string, testTurnId: string) => void) | undefined;
}) {
  const recordings = use(RecordingNavigation);
  const recording =
    test.status !== "running" && test.recording.state === "available" ? test.recording : null;
  const playable = recording !== null && recordings !== undefined;
  const repair = appTestRepairPrompt(test);
  const total = test.counts.passed + test.counts.failed + test.counts.untested;
  return (
    // A transcript card, in the changed-files card's family: a header line with mono counts, then
    // the assertions beside the recording's first frame.
    <section aria-label="App test results" className="surface-rim rounded-lg bg-field">
      <div className="flex items-center gap-2 px-3 py-2">
        <MonitorPlay aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 font-medium text-ink text-xs">
          <h3>
            {test.status === "running"
              ? "Testing the app…"
              : test.status === "interrupted"
                ? "Test interrupted"
                : "Test results"}
          </h3>
          <span className="inline-flex items-center gap-2 font-mono font-normal tabular-nums">
            <TestCounts counts={test.counts} />
          </span>
        </div>
        {test.counts.failed > 0 && (
          <button
            type="button"
            disabled={running || !onFix || repair === undefined}
            onClick={() => {
              if (repair !== undefined) onFix?.(repair, test.turnId);
            }}
            className={ACCENT_BUTTON}
          >
            Fix it
          </button>
        )}
      </div>
      <div className="flex gap-3 pr-3 pb-3">
        <div className="min-w-0 flex-1">
          {total === 0 && test.status !== "running" && (
            <p className="px-3 py-1.5 text-[13px] text-muted leading-5">
              No assertions were recorded.
            </p>
          )}
          {test.assertions.length > 0 && (
            <ul>
              {test.assertions.map((assertion) => (
                <li key={assertion.id} className="flex gap-2.5 px-3 py-1.5">
                  <AssertionMark result={assertion.result} className="mt-0.5 size-3.5 shrink-0" />
                  <span
                    className={`min-w-0 text-[13px] leading-5 ${assertion.result === "failed" ? "text-ink" : "text-ink-2"}`}
                  >
                    {assertion.expectation}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <button
          type="button"
          disabled={!playable}
          aria-label={
            recording ? `Watch recording, ${clock(recording.durationMs / 1000)}` : "Watch recording"
          }
          title={playable ? "Watch this app test" : "No recording is available."}
          onClick={() => recordings?.watch(test.turnId)}
          className="group relative mt-1.5 aspect-[4/3] w-[132px] shrink-0 self-start overflow-hidden rounded-md bg-surface shadow-hairline enabled:cursor-pointer disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {recording && recordings && (
            // The recording's own first frame, drawn by the browser from the video's metadata. The
            // media fragment asks for that frame explicitly, the usual way to get one drawn by Safari on
            // iOS, which does not preload. Not yet checked on a device.
            <video
              aria-hidden="true"
              src={`${recordings.videoUrl(test.turnId)}#t=0.001`}
              crossOrigin="use-credentials"
              muted
              playsInline
              preload="metadata"
              tabIndex={-1}
              className="size-full object-cover"
            />
          )}
          <span className="absolute inset-0 grid place-items-center bg-surface/35">
            <span
              className={`surface-glass grid size-8 place-items-center rounded-full ${playable ? "text-ink" : "text-muted"}`}
            >
              <Play aria-hidden="true" className="size-3 fill-current" />
            </span>
          </span>
          {recording && (
            <span className="surface-glass absolute right-1.5 bottom-1 rounded px-1 font-mono text-[10px] text-ink tabular-nums leading-4">
              {clock(recording.durationMs / 1000)}
            </span>
          )}
        </button>
      </div>
    </section>
  );
}
