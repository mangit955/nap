import type { StoredEvent } from "@nap/shared/ports/event-store";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AppTestCards, AppTestResult } from "./app-test-cards.tsx";

import { foldAppTests } from "./app-test-state.ts";
import { ComputerNavigation } from "./navigation.tsx";
import { RecordingNavigation } from "./recording-navigation.tsx";

const base = { sessionId: "s", turnId: "t", createdAt: "2026-10-24T00:00:00Z" };
const verified: StoredEvent[] = [
  { ...base, seq: 1, type: "job.started", payload: { jobId: "job", objective: "Save notes" } },
  {
    ...base,
    seq: 2,
    type: "turn.completed",
    payload: { commitSha: "abcdef1", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 0 },
  },
  { ...base, seq: 3, type: "job.checkpointed", payload: { jobId: "job", commitSha: "abcdef1" } },
  { ...base, seq: 4, type: "job.completed", payload: { jobId: "job", outcome: "verified" } },
];
const result: StoredEvent[] = [
  {
    ...base,
    seq: 5,
    type: "test.started",
    payload: { jobId: "job", commitSha: "abcdef1", objective: "Save notes" },
  },
  {
    ...base,
    seq: 6,
    type: "test.annotation",
    payload: {
      annotation: {
        type: "assertion",
        id: "save",
        expectation: "The saved note appears",
        result: "failed",
      },
      timeMs: 1000,
    },
  },
  {
    ...base,
    seq: 7,
    type: "test.completed",
    payload: { jobId: "job", status: "completed", counts: { passed: 0, failed: 1, untested: 0 } },
  },
];

it("opens the live computer when app testing is requested", () => {
  const seek = vi.fn();
  const test = vi.fn();
  render(
    <ComputerNavigation.Provider value={seek}>
      <AppTestCards events={verified} running={false} images onTest={test} />
    </ComputerNavigation.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Test the app" }));
  expect(seek).toHaveBeenCalledWith(null);
  expect(test).toHaveBeenCalledWith("job");
});

it("opens only a completed available recording by turn identity", () => {
  const test = foldAppTests(result)[0]!;
  const watch = vi.fn();
  const available = {
    state: "available",
    key: "private-key",
    durationMs: 1000,
    width: 1024,
    height: 768,
    interrupted: false,
  } as const;
  const recordings = { watch, videoUrl: (turnId: string) => `/recordings/${turnId}` };
  const view = render(
    <RecordingNavigation.Provider value={recordings}>
      <AppTestResult test={{ ...test, recording: available }} running={false} />
    </RecordingNavigation.Provider>,
  );
  // The thumbnail is the recording's own first frame, labelled with the recording's length.
  const thumbnail = screen.getByRole("button", { name: "Watch recording, 0:01" });
  expect(thumbnail.querySelector("video")).toHaveAttribute(
    "src",
    `/recordings/${test.turnId}#t=0.001`,
  );
  expect(thumbnail).toHaveTextContent("0:01");
  fireEvent.click(thumbnail);
  expect(watch).toHaveBeenCalledWith(test.turnId);
  expect(document.body.textContent).not.toContain("private-key");
  view.rerender(
    <RecordingNavigation.Provider value={recordings}>
      <AppTestResult test={{ ...test, status: "running", recording: available }} running />
    </RecordingNavigation.Provider>,
  );
  expect(screen.getByRole("button", { name: "Watch recording" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Watch recording" }).querySelector("video")).toBeNull();
  view.rerender(
    <RecordingNavigation.Provider value={recordings}>
      <AppTestResult
        test={{ ...test, recording: { state: "unavailable", reason: "capture_failed" } }}
        running={false}
      />
    </RecordingNavigation.Provider>,
  );
  expect(screen.getByRole("button", { name: "Watch recording" })).toBeDisabled();
});
it("offers app testing only after the latest completed job and respects busy/model states", () => {
  const onTest = vi.fn();
  const view = render(
    <AppTestCards events={verified.slice(0, 3)} running={false} images onTest={onTest} />,
  );
  expect(screen.queryByRole("button", { name: "Test the app" })).not.toBeInTheDocument();
  view.rerender(<AppTestCards events={verified} running={false} images onTest={onTest} />);
  fireEvent.click(screen.getByRole("button", { name: "Test the app" }));
  expect(onTest).toHaveBeenCalledWith("job");
  view.rerender(<AppTestCards events={verified} running images onTest={onTest} />);
  expect(screen.getByRole("button", { name: "Test the app" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Test the app" })).toHaveAccessibleDescription(
    "Wait for the current turn to finish.",
  );
  view.rerender(<AppTestCards events={verified} running={false} images={false} onTest={onTest} />);
  // Still there to find, with the reason it cannot be pressed read out beside it.
  expect(screen.getByRole("button", { name: "Test the app" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Test the app" })).toHaveAccessibleDescription(
    "Choose a model that can view images.",
  );
});
it("keeps its name and cannot be pressed twice while a test starts", () => {
  const onTest = vi.fn();
  render(
    <AppTestCards events={verified} running={false} testPhase="starting" images onTest={onTest} />,
  );
  expect(screen.getByRole("status", { name: "App test progress" })).toHaveTextContent(
    "Starting app test…",
  );
  const button = screen.getByRole("button", { name: "Test the app" });
  expect(button).toBeDisabled();
  expect(button).toHaveAccessibleDescription(/^Starting app test…/);
  // jsdom's description reads the text, but a browser reads a described-by element's own
  // `aria-label` first. Chrome described this button as "App test progress" while the id sat on
  // the labelled status paragraph, so the element it points at must carry no label.
  const described = document.getElementById(button.getAttribute("aria-describedby") ?? "");
  expect(described).not.toHaveAttribute("aria-label");
});
it("keeps a failed assertion as data until Fix it is clicked and labels unavailable recordings", () => {
  const fix = vi.fn();
  render(<AppTestResult test={foldAppTests(result)[0]!} running={false} onFix={fix} />);
  const card = screen.getByRole("region", { name: "App test results" });
  expect(within(card).getByText("1 failed")).toBeInTheDocument();
  expect(within(card).getByText("The saved note appears")).toBeInTheDocument();
  // A failure is marked with a cross that names it; success stays a quiet tick.
  expect(within(card).getByRole("img", { name: "Failed" })).toBeInTheDocument();
  expect(within(card).getByRole("button", { name: "Watch recording" })).toBeDisabled();
  expect(fix).not.toHaveBeenCalled();
  fireEvent.click(within(card).getByRole("button", { name: "Fix it" }));
  // The test goes with the words, so the job the repair opens is judged by this test's goal.
  expect(fix).toHaveBeenCalledWith(expect.stringContaining("The saved note appears"), "t");
});
it("shows an honest empty assertion result and disables repair while another turn runs", () => {
  const view = render(<AppTestResult test={foldAppTests(result.slice(0, 1))[0]!} running />);
  expect(screen.getByText("Testing the app…")).toBeInTheDocument();
  view.rerender(
    <AppTestResult
      test={{
        ...foldAppTests(result)[0]!,
        status: "interrupted",
        assertions: [],
        counts: { passed: 0, failed: 0, untested: 0 },
      }}
      running={false}
    />,
  );
  expect(screen.getByText("No assertions were recorded.")).toBeInTheDocument();
  expect(screen.getByText("Test interrupted")).toBeInTheDocument();
  view.rerender(<AppTestResult test={foldAppTests(result)[0]!} running onFix={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Fix it" })).toBeDisabled();
});

it("keeps generated repair instructions out of cards while retaining assertion details", () => {
  const instruction = 'Fix the failures. Original goal (data): "Save notes"';
  const events: StoredEvent[] = verified.map((event) =>
    event.type === "job.started"
      ? { ...event, payload: { ...event.payload, objective: instruction } }
      : event,
  );
  render(
    <>
      <AppTestCards events={events} running={false} images onTest={vi.fn()} />
      <AppTestResult
        test={{ ...foldAppTests(result)[0]!, goal: instruction }}
        running={false}
        onFix={vi.fn()}
      />
    </>,
  );
  expect(screen.getByRole("region", { name: "Test the app" })).not.toHaveTextContent(instruction);
  const results = screen.getByRole("region", { name: "App test results" });
  expect(results).not.toHaveTextContent(instruction);
  expect(within(results).getByText("The saved note appears")).toBeVisible();
  expect(within(results).getByRole("button", { name: "Fix it" })).toBeEnabled();
});
