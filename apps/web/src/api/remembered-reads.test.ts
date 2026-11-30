import { expect, it } from "vitest";
import {
  type Answer,
  forgetRememberedReads,
  rememberedEpoch,
  rememberedKey,
  rememberedRead,
} from "./remembered-reads.ts";

/** A read that answers when the test says, so its order against others can be chosen. */
function held<T>() {
  let settle: (answer: Answer<T>) => void = () => {};
  const promise = new Promise<Answer<T>>((resolve) => {
    settle = resolve;
  });
  let calls = 0;
  return {
    load: () => {
      calls += 1;
      return promise;
    },
    answer: (value: T) => settle({ ok: true, value }),
    fail: () => settle({ ok: false, error: "down" }),
    calls: () => calls,
  };
}

const key = rememberedKey("owner-a", "https://api.example/sessions");

it("keeps nothing until an answer is in, then keeps it", async () => {
  const store = rememberedRead<string>();
  const read = held<string>();
  const pending = store.read(key, read.load);
  expect(store.peek(key)).toBeUndefined();
  read.answer("first");
  await pending;
  expect(store.peek(key)).toBe("first");
});

it("shares a read on its way with a joiner, and sends another for a read that does not join", async () => {
  const store = rememberedRead<string>();
  const first = held<string>();
  const second = held<string>();
  const a = store.read(key, first.load);
  const b = store.read(key, second.load, { join: true });
  expect(second.calls()).toBe(0);
  const c = store.read(key, second.load);
  expect(second.calls()).toBe(1);
  first.answer("one");
  second.answer("two");
  expect(await a).toEqual({ ok: true, value: "one" });
  expect(await b).toEqual({ ok: true, value: "one" });
  expect(await c).toEqual({ ok: true, value: "two" });
  expect(store.peek(key)).toBe("two");
});

it("never lets a read sent before a write replace what the write kept, nor be joined", async () => {
  const store = rememberedRead<string>();
  const before = held<string>();
  const pending = store.read(key, before.load);
  store.put(key, "pinned");
  const after = held<string>();
  void store.read(key, after.load, { join: true });
  // The read in flight may not have seen the write, so a mount sends its own.
  expect(after.calls()).toBe(1);
  before.answer("unpinned");
  await pending;
  expect(store.peek(key)).toBe("pinned");
});

it("keeps a failed read's answer out, and the last good one in", async () => {
  const store = rememberedRead<string>();
  store.put(key, "good");
  const read = held<string>();
  const pending = store.read(key, read.load);
  read.fail();
  expect(await pending).toEqual({ ok: false, error: "down" });
  expect(store.peek(key)).toBe("good");
});

it("keeps one person's answer from another", () => {
  const store = rememberedRead<string>();
  store.put(rememberedKey("owner-a", "https://api.example/sessions"), "a's list");
  expect(store.peek(rememberedKey("owner-b", "https://api.example/sessions"))).toBeUndefined();
});

it("forgets everything on sign-out, and keeps nothing a read or write from before it brings back", async () => {
  const store = rememberedRead<string>();
  store.put(key, "a's list");
  const since = rememberedEpoch();
  const read = held<string>();
  const pending = store.read(key, read.load);
  forgetRememberedReads();
  expect(store.peek(key)).toBeUndefined();
  read.answer("a's list, late");
  await pending;
  store.put(key, "a's write, late", since);
  expect(store.peek(key)).toBeUndefined();
});

it("changes every answer held, and refuses a read on its way from bringing back what it took out", async () => {
  const store = rememberedRead<string[]>();
  const other = rememberedKey("owner-a", "https://other.example/sessions");
  store.put(key, ["kept", "gone"]);
  store.put(other, ["gone"]);
  const read = held<string[]>();
  const pending = store.read(key, read.load);
  store.update((rows) => rows.filter((row) => row !== "gone"));
  expect(store.peek(key)).toEqual(["kept"]);
  expect(store.peek(other)).toEqual([]);
  read.answer(["kept", "gone"]);
  await pending;
  expect(store.peek(key)).toEqual(["kept"]);
});

it("refuses a read on its way from keeping what an update took out, though nothing was held yet", async () => {
  const store = rememberedRead<string[]>();
  const read = held<string[]>();
  const pending = store.read(key, read.load);
  store.update((rows) => rows.filter((row) => row !== "gone"));
  read.answer(["kept", "gone"]);
  await pending;
  expect(store.peek(key)).toBeUndefined();
});
