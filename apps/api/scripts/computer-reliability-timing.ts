import type { StoredEvent } from "@nap/shared/ports/event-store";

/** One `computer` call, timed from the events it wrote. Milliseconds. */
export type CallTiming = {
  toolCallId: string;
  /** From the call to its result. */
  totalMs: number;
  /** From `starting` to `ready`, when the call said it was starting the desktop. */
  startMs: number | null;
  /** From the call to its screenshot being stored. */
  screenshotMs: number | null;
};
/**
 * `testMs` is the whole app test, from `test.started` to `test.completed`: it includes bringing
 * the desktop up for the recording, which happens before the turn itself starts.
 */
export type TurnTiming = {
  testMs: number | null;
  /**
   * From `test.started` to the recording starting: on a fresh machine, the desktop's cold start,
   * the encoder's first run and the capture beginning.
   */
  captureMs: number | null;
  turnMs: number | null;
  calls: CallTiming[];
};

const at = (event: StoredEvent) => Date.parse(event.createdAt);

/**
 * How long a turn's computer calls took, read back from its log: the same figures on any
 * machine and any version of Nap, since every version writes these events.
 */
export function turnTiming(events: readonly StoredEvent[], turnId: string): TurnTiming {
  const own = events.filter((event) => event.turnId === turnId);
  const begun = own.find((event) => event.type === "turn.started");
  const ended = own.find(
    (event) => event.type === "turn.completed" || event.type === "turn.failed",
  );
  const calls: CallTiming[] = [];
  for (const call of own) {
    if (call.type !== "tool.call" || call.payload.toolName !== "computer") continue;
    const id = call.payload.toolCallId;
    const mine = own.filter(
      (event) =>
        (event.type === "tool.result" ||
          event.type === "computer.status" ||
          event.type === "computer.screenshot") &&
        event.payload.toolCallId === id,
    );
    const result = mine.find((event) => event.type === "tool.result");
    if (!result) continue;
    const starting = mine.find(
      (event) => event.type === "computer.status" && event.payload.state === "starting",
    );
    const ready = mine.find(
      (event) => event.type === "computer.status" && event.payload.state === "ready",
    );
    const screenshot = mine.find((event) => event.type === "computer.screenshot");
    calls.push({
      toolCallId: id,
      totalMs: at(result) - at(call),
      startMs: starting && ready ? at(ready) - at(starting) : null,
      screenshotMs: screenshot ? at(screenshot) - at(call) : null,
    });
  }
  const tested = events.find((event) => event.type === "test.started");
  const tests = events.find((event) => event.type === "test.completed");
  const recording = events.find(
    (event) => event.type === "test.recording" && event.payload.recording.state === "started",
  );
  return {
    testMs: tested && tests ? at(tests) - at(tested) : null,
    captureMs: tested && recording ? at(recording) - at(tested) : null,
    turnMs: begun && ended ? at(ended) - at(begun) : null,
    calls,
  };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Medians over runs. A run's first call is apart from the rest: on a fresh machine it is the one
 * that waits for the desktop to come up, and folding it in would hide either half.
 */
export function timingSummary(turns: readonly TurnTiming[]) {
  const first = turns.flatMap((turn) => turn.calls.slice(0, 1));
  const later = turns.flatMap((turn) => turn.calls.slice(1));
  const numbers = (values: (number | null)[]) => values.filter((value) => value !== null);
  return {
    turns: turns.length,
    medianTestMs: median(numbers(turns.map((turn) => turn.testMs))),
    medianCaptureMs: median(numbers(turns.map((turn) => turn.captureMs))),
    medianTurnMs: median(numbers(turns.map((turn) => turn.turnMs))),
    medianFirstCallMs: median(first.map((call) => call.totalMs)),
    medianFirstStartMs: median(numbers(first.map((call) => call.startMs))),
    medianLaterCallMs: median(later.map((call) => call.totalMs)),
    medianLaterStartMs: median(numbers(later.map((call) => call.startMs))),
  };
}
