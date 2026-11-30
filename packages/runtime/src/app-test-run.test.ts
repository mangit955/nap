import { expect, it, vi } from "vitest";
import { AppTestRun } from "./app-test-run.ts";

const declaration = {
  type: "assertion",
  id: "save",
  expectation: "The saved item appears",
  result: "untested",
} as const;
function fixture() {
  let time = 1000;
  const emit = vi.fn();
  const run = new AppTestRun({ now: () => time, emit });
  return {
    run,
    emit,
    tick: () => {
      time += 250;
    },
  };
}
it("records expectations before input and requires a later screenshot before a verdict", async () => {
  const { run, emit, tick } = fixture();
  expect(
    (await run.annotate({ type: "test_start", id: "main", description: "Save an item" })).ok,
  ).toBe(true);
  expect(run.beforeAction({ action: "left_click", coordinate: [1, 2] }).ok).toBe(false);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  expect((await run.annotate(declaration)).ok).toBe(true);
  expect(run.beforeAction({ action: "left_click", coordinate: [1, 2] }).ok).toBe(true);
  run.afterAction({ action: "left_click", coordinate: [1, 2] }, true);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  tick();
  run.screenshotStored("frame");
  run.delivered(["frame"]);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(true);
  expect(run.counts()).toEqual({ passed: 1, failed: 0, untested: 0 });
  expect(emit).toHaveBeenLastCalledWith({
    annotation: { ...declaration, result: "passed" },
    timeMs: 250,
  });
  expect(run.beforeAction({ action: "type", text: "private" }).ok).toBe(false);
});
it("rejects late expectations, changed expectations, duplicate IDs and out-of-chapter results", async () => {
  const { run } = fixture();
  expect((await run.annotate(declaration)).ok).toBe(false);
  await run.annotate({ type: "setup", description: "Open the app" });
  expect(run.beforeAction({ action: "key", text: "ctrl+l" }).ok).toBe(true);
  await run.annotate({ type: "test_start", id: "main", description: "Save" });
  await run.annotate(declaration);
  run.screenshotStored("frame");
  run.delivered(["frame"]);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  run.beforeAction({ action: "type", text: "item" });
  run.afterAction({ action: "type", text: "item" }, true);
  run.screenshotStored("frame");
  run.delivered(["frame"]);
  expect(
    (await run.annotate({ ...declaration, expectation: "different", result: "passed" })).ok,
  ).toBe(false);
  expect((await run.annotate(declaration)).ok).toBe(false);
  await run.annotate({ type: "test_start", id: "other", description: "Other" });
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  expect((await run.annotate({ type: "test_start", id: "main", description: "Again" })).ok).toBe(
    false,
  );
});
it("keeps failed and untested assertions separate and exposes no repair callback", async () => {
  const { run } = fixture();
  await run.annotate({ type: "test_start", id: "main", description: "Save" });
  await run.annotate(declaration);
  run.beforeAction({ action: "left_click", coordinate: [1, 2] });
  run.afterAction({ action: "left_click", coordinate: [1, 2] }, true);
  run.screenshotStored("frame");
  run.delivered(["frame"]);
  await run.annotate({ ...declaration, result: "failed" });
  await run.annotate({ ...declaration, id: "later" });
  expect(run.counts()).toEqual({ passed: 0, failed: 1, untested: 1 });
  expect((await run.annotate({ type: "setup", description: "Late setup" })).ok).toBe(false);
});

it("timestamps annotations with encoder time and awaits it before emission", async () => {
  const { run, emit } = fixture();
  let ready: ((time: number | null) => void) | undefined;
  const pending = run.annotate(
    { type: "setup", description: "Open the app" },
    () =>
      new Promise<number | null>((resolve) => {
        ready = resolve;
      }),
  );
  expect(emit).not.toHaveBeenCalled();
  if (!ready) throw new Error("Encoder clock was not requested.");
  ready(375);
  expect((await pending).ok).toBe(true);
  expect(emit).toHaveBeenLastCalledWith({
    annotation: { type: "setup", description: "Open the app" },
    timeMs: 375,
  });
});

it("keeps stored screenshots ineligible until delivered and invalidates them after uncertain input", async () => {
  const { run } = fixture();
  await run.annotate({ type: "test_start", id: "main", description: "Save" });
  await run.annotate(declaration);
  run.afterAction({ action: "left_click", coordinate: [1, 2] }, true);
  run.screenshotStored("earlier");
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  run.afterAction({ action: "key", text: "Return" }, false);
  run.delivered(["earlier"]);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  run.screenshotStored("after-failure");
  run.delivered(["after-failure"]);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(false);
  expect(run.beforeAction({ action: "left_click", coordinate: [1, 2] }).ok).toBe(true);
  run.afterAction({ action: "left_click", coordinate: [1, 2] }, true);
  run.screenshotStored("fresh");
  run.delivered(["missing", "fresh"]);
  expect((await run.annotate({ ...declaration, result: "passed" })).ok).toBe(true);
});
it("names what is still untested when it refuses a verdict, so a model can correct the id", async () => {
  // Seen in the reliability run: a model gave a verdict under an id it never declared (or under
  // the test's own id), was told only that it did not match, and left the real assertion untested.
  const { run } = fixture();
  await run.annotate({ type: "test_start", id: "main", description: "Save an item" });
  await run.annotate(declaration);
  const wrongId = await run.annotate({ ...declaration, id: "main", result: "passed" });
  expect(wrongId.ok).toBe(false);
  if (wrongId.ok) throw new Error("unreachable");
  expect(wrongId.error.message).toMatch(/^A verdict must match an untested assertion/);
  expect(wrongId.error.message).toContain('"save": "The saved item appears"');
});
it("says a verdict needs input after its declaration, and which assertion is waiting", async () => {
  const { run } = fixture();
  await run.annotate({ type: "test_start", id: "main", description: "Save an item" });
  await run.annotate(declaration);
  run.screenshotStored("frame");
  run.delivered(["frame"]);
  const early = await run.annotate({ ...declaration, result: "passed" });
  expect(early.ok).toBe(false);
  if (early.ok) throw new Error("unreachable");
  expect(early.error.message).toMatch(/^Perform the action and inspect a new screenshot/);
  expect(early.error.message).toContain('"save"');
  expect(early.error.message).toMatch(/no input since it was declared/);
});
it("does not claim there was no input when the input ran but its screenshot has not been seen", async () => {
  // Seen when the reliability harness was broken on purpose: a verdict in the same batch as its
  // click was told the assertion "has had no input", which was false and points the model at the
  // wrong correction. What it lacks is a screenshot of that input reaching it.
  const { run } = fixture();
  await run.annotate({ type: "test_start", id: "main", description: "Save an item" });
  await run.annotate(declaration);
  run.afterAction({ action: "left_click", coordinate: [1, 2] }, true);
  const sameBatch = await run.annotate({ ...declaration, result: "passed" });
  expect(sameBatch.ok).toBe(false);
  if (sameBatch.ok) throw new Error("unreachable");
  expect(sameBatch.error.message).toMatch(/^Perform the action and inspect a new screenshot/);
  expect(sameBatch.error.message).not.toMatch(/no input/);
  expect(sameBatch.error.message).toMatch(/"save" has had input, but no screenshot taken after it/);
});

// The computer tool checks a whole stretch of input before any of it runs, in one round trip, so
// whether input is allowed may depend only on annotations, never on the input before it.
it("allows or refuses input on its annotations alone, whatever input came before", async () => {
  const click = { action: "left_click" as const, coordinate: [1, 1] as [number, number] };
  const states: ((run: AppTestRun) => Promise<unknown>)[] = [
    async () => {},
    async (run) => run.annotate({ type: "setup", description: "Open" }),
    async (run) => run.annotate({ type: "test_start", id: "t", description: "Test" }),
    async (run) => {
      await run.annotate({ type: "test_start", id: "t", description: "Test" });
      await run.annotate({ type: "assertion", id: "a", expectation: "Shown", result: "untested" });
    },
  ];
  for (const state of states)
    for (const outcomes of [[true], [false], [true, false, true]]) {
      const run = new AppTestRun({ emit: () => {} });
      await state(run);
      const before = run.beforeAction(click).ok;
      for (const succeeded of outcomes) {
        run.afterAction(click, succeeded);
        expect(run.beforeAction(click).ok).toBe(before);
      }
    }
});
