import { describe, expect, it } from "vitest";
import { TaskDeadline } from "./task-deadline.ts";

function deadline(seconds: number) {
  let now = 0;
  const notified: string[] = [];
  const reminders = new TaskDeadline({
    startedAt: 0,
    endsAt: seconds * 1_000,
    reviewStopsBeforeMs: 60_000,
    clock: () => now,
    notify: (text) => notified.push(text),
  });
  return {
    at(second: number) {
      now = second * 1_000;
      return reminders.beforeModel();
    },
    notified,
  };
}

describe("TaskDeadline", () => {
  it("gives nothing before a third of the time, then each reminder once", () => {
    const task = deadline(900);
    expect(task.at(299)).toBeUndefined();
    expect(task.at(300)).toMatch(/^A third of this task's time has gone; it ends at 00:15:00 UTC/);
    expect(task.at(500)).toBeUndefined();
    expect(task.at(720)).toMatch(/^About 3 minutes of this task's time are left/);
    expect(task.at(899)).toBeUndefined();
    expect(task.notified).toHaveLength(2);
  });

  it("gives only the later reminder when one request comes after both points", () => {
    const task = deadline(900);
    expect(task.at(800)).toMatch(/^About 3 minutes/);
    expect(task.at(850)).toBeUndefined();
    expect(task.notified).toHaveLength(1);
  });

  it("leaves at most five minutes at the end of a long task", () => {
    const task = deadline(3_600);
    expect(task.at(3_299)).toMatch(/^A third/);
    expect(task.at(3_300)).toMatch(/^About 5 minutes/);
  });

  it("on a short task, comes early enough for a claim to beat the review's stop", () => {
    // A fifth of five minutes is one minute, the review's own stop; the floor makes it two.
    const task = deadline(300);
    expect(task.at(100)).toMatch(/^A third/);
    expect(task.at(179)).toBeUndefined();
    expect(task.at(180)).toMatch(/^About 2 minutes/);
  });

  it("never comes before the first reminder on a task too short for both", () => {
    const task = deadline(150);
    expect(task.at(49)).toBeUndefined();
    expect(task.at(50)).toMatch(/^About 2 minutes/);
    expect(task.notified).toHaveLength(1);
  });

  it("says nothing about checking the work, as the task prompt does not", () => {
    const task = deadline(900);
    for (const text of [task.at(300), task.at(720)])
      expect(text).not.toMatch(/\bverif|double.check|re-check|check|test/i);
  });
});
