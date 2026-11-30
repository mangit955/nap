import type { StoredEvent } from "@nap/shared/ports/event-store";
import { expect, it } from "vitest";
import { median, timingSummary, turnTiming } from "./computer-reliability-timing.ts";

const TURN = "turn";
let seq = 0;
const event = (ms: number, type: string, payload: Record<string, unknown>, turnId = TURN) =>
  ({
    type,
    sessionId: "s",
    turnId,
    seq: ++seq,
    createdAt: new Date(Date.UTC(2026, 10, 30) + ms).toISOString(),
    payload,
  }) as StoredEvent;
const call = (ms: number, toolCallId: string, toolName = "computer") =>
  event(ms, "tool.call", { toolCallId, toolName, input: {} });
const result = (ms: number, toolCallId: string, toolName = "computer") =>
  event(ms, "tool.result", { toolCallId, toolName, ok: true, output: "" });
const status = (ms: number, toolCallId: string, state: "starting" | "ready") =>
  event(ms, "computer.status", { toolCallId, state });
const shot = (ms: number, toolCallId: string) =>
  event(ms, "computer.screenshot", { toolCallId, key: "k", width: 1024, height: 768 });

it("times each computer call of the turn from its own events, and the turn from start to end", () => {
  const log = [
    event(-3000, "test.started", { jobId: "j", commitSha: "c", objective: "o" }),
    event(-1000, "test.recording", { recording: { state: "started" } }),
    event(0, "turn.started", { source: "user" }),
    call(100, "a"),
    status(110, "a", "starting"),
    status(5110, "a", "ready"),
    shot(6000, "a"),
    result(6100, "a"),
    call(6200, "b", "read_file"),
    result(6300, "b", "read_file"),
    call(7000, "c"),
    shot(7800, "c"),
    result(7900, "c"),
    call(8000, "elsewhere"),
    event(8000, "turn.completed", { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 }),
    event(9500, "test.completed", {
      jobId: "j",
      status: "completed",
      counts: { passed: 1, failed: 0, untested: 0 },
    }),
    // Another turn's call is not this one's.
    call(9000, "other-turn"),
  ];
  log[log.length - 1] = { ...call(9000, "other-turn"), turnId: "another" } as StoredEvent;
  expect(turnTiming(log, TURN)).toEqual({
    testMs: 12500,
    captureMs: 2000,
    turnMs: 8000,
    calls: [
      { toolCallId: "a", totalMs: 6000, startMs: 5000, screenshotMs: 5900 },
      { toolCallId: "c", totalMs: 900, startMs: null, screenshotMs: 800 },
    ],
  });
});

it("takes medians, keeping each run's first call apart from the rest", () => {
  expect(median([])).toBeNull();
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 3, 2])).toBe(2.5);
  const call = (totalMs: number, startMs: number | null) => ({
    toolCallId: "x",
    totalMs,
    startMs,
    screenshotMs: null,
  });
  expect(
    timingSummary([
      { testMs: 30, captureMs: 4, turnMs: 10, calls: [call(5, 4), call(1, 0.5), call(2, null)] },
      { testMs: null, captureMs: null, turnMs: 20, calls: [call(7, 6)] },
    ]),
  ).toEqual({
    turns: 2,
    medianTestMs: 30,
    medianCaptureMs: 4,
    medianTurnMs: 15,
    medianFirstCallMs: 6,
    medianFirstStartMs: 5,
    medianLaterCallMs: 1.5,
    medianLaterStartMs: 0.5,
  });
});
