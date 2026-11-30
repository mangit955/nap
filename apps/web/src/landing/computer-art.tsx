"use client";

import type { ComputerAnnotation } from "@nap/shared/computer";
import { Monitor } from "lucide-react";
import { NapMark } from "../brand/nap-mark.tsx";
import { ChatTranscript } from "../chat/chat-transcript.tsx";
import type { TranscriptItem } from "../chat/transcript.ts";
import type { AppTestState } from "../computer/app-test-state.ts";
import { BrowserToolbar } from "../workspace/browser-toolbar.tsx";
import { BookingPreview } from "./booking-preview.tsx";
import { DemoFrame, Panel } from "./demo-window.tsx";
import { ROW_WIDTH } from "./feature-art.tsx";
import "./computer-art.css";

/**
 * The computer-use row's picture: the agent testing an app it built, in a browser on its own
 * desktop, and the result as the transcript shows it.
 *
 * Two windows on the backdrop, as the review row has. The desktop draws the example booking app
 * (`booking-preview.tsx`, the one `/demo/booking` serves) with the agent's pointer over it; the
 * chat draws the product's own app-test card, with its passed and failed assertions and its Fix it.
 *
 * It plays in three beats (`use-beats.ts`), each an assertion made: the pointer moves to what it
 * is asserting and the card gains that assertion's result. The third fails. It is a real gap in the
 * example: its dates are buttons with no arrow-key handling.
 */

/** When the second and third assertions are made, after the row arrives. */
export const COMPUTER_BEATS = [1500, 3000] as const;

const GOAL = "Let a guest choose dates and reserve a stay at the Heather Cabin.";
const ASSERTIONS: Extract<ComputerAnnotation, { type: "assertion" }>[] = [
  {
    type: "assertion",
    id: "dates",
    expectation: "Choosing an arrival date updates the stay's dates",
    result: "passed",
  },
  {
    type: "assertion",
    id: "total",
    expectation: "A longer stay updates the total",
    result: "passed",
  },
  {
    type: "assertion",
    id: "keyboard",
    expectation: "The arrow keys move between arrival dates",
    result: "failed",
  },
];

/** The app test after `made` assertions: still running until the last one is in. */
export function appTest(made: number): AppTestState {
  const assertions = ASSERTIONS.slice(0, made);
  const counts = { passed: 0, failed: 0, untested: 0 };
  for (const assertion of assertions) counts[assertion.result] += 1;
  return {
    turnId: "computer-test",
    jobId: "computer-job",
    goal: GOAL,
    status: made >= ASSERTIONS.length ? "completed" : "running",
    assertions,
    annotations: [],
    // A recording is kept, but there is nothing to play in a picture; the card says so by drawing
    // its thumbnail without a frame.
    recording: { state: "none" },
    counts,
  };
}

function transcript(made: number): TranscriptItem[] {
  return [
    {
      kind: "message",
      key: 1,
      from: "agent",
      text: "Testing the booking flow on my desktop: picking dates, changing the stay, and getting around it with the keyboard.",
    },
    { kind: "app-test", key: 2, test: appTest(made) },
  ];
}

/** The card offers Fix it only to a transcript that can send it. Nothing in a picture is sent. */
const noop = () => {};

export function ComputerArt({ shown = COMPUTER_BEATS.length + 1 }: { shown?: number }) {
  const made = Math.min(shown, ASSERTIONS.length);
  return (
    <DemoFrame
      label="Nap testing a booking app in a browser on its own desktop: two assertions passed, one failed, with Fix it offered"
      className="lp-computer-demo"
      wide={{ width: ROW_WIDTH, height: 640 }}
      narrow={{ width: 360, height: 920 }}
    >
      <div className="lp-computer" data-assertion={made}>
        <Panel
          icon={<Monitor className="size-3.5" />}
          title="Computer"
          aside="Recording"
          className="lp-computer-desktop"
        >
          <BrowserToolbar
            route="/stays/heather-cabin"
            previewUrl={undefined}
            onRouteChange={noop}
            onReload={noop}
          />
          <div className="lp-computer-screen">
            <BookingPreview />
            <Pointer />
          </div>
        </Panel>
        <Panel
          icon={<NapMark className="size-3.5" />}
          title="nap"
          aside="Test the app"
          className="lp-computer-chat"
        >
          <ChatTranscript items={transcript(made)} onRetry={noop} />
        </Panel>
      </div>
    </DemoFrame>
  );
}

/** The agent's pointer. It travels between the things it asserts (`computer-art.css`). */
function Pointer() {
  return (
    <svg
      aria-hidden="true"
      className="lp-computer-pointer"
      viewBox="0 0 16 20"
      width="16"
      height="20"
    >
      <path
        d="M1 1v15.5l4.2-4 2.7 6.2 2.6-1.1-2.7-6.1H14z"
        fill="var(--color-ink)"
        stroke="var(--color-panel)"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}
