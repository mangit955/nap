import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { showToast } from "../ui/toasts.ts";
import { sessionActions, working } from "./session-list-actions.ts";

vi.mock("../ui/toasts.ts", () => ({ showToast: vi.fn() }));

/**
 * What the session list does to rows, without drawing it: every action ends as `NavigationStep`s
 * handed to `onApply`, labelled for the undo toast, and a row that is working is left alone by
 * the actions that would take it out of the inbox.
 */

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

const row = (name: string, activity: SessionSummary["activity"] = "completed"): SessionSummary => ({
  projectId: `${name}-id`,
  name,
  status: "ready",
  sandboxId: "sandbox",
  sessionIds: [],
  createdAt: "2026-12-19T10:00:00.000Z",
  updatedAt: "2026-12-19T10:00:00.000Z",
  navigation: NavigationSchema.parse({}),
  revision: 0,
  activity,
  activityAt: null,
  requestedAt: null,
  repository: "example/storefront",
  branch: "nap/header",
  pullRequest: null,
  pendingFeedback: 0,
  runStartedAt: null,
  turnFinishedAt: null,
  diff: null,
  model: null,
  titling: false,
});

function setup(rows: SessionSummary[], { live = true } = {}) {
  const onApply = vi.fn(async () => true);
  const onDelete = vi.fn();
  const byId = new Map(rows.map((each) => [each.projectId, each]));
  const handlers = live ? { onApply, onDelete } : { onApply: undefined, onDelete: undefined };
  return { onApply, onDelete, ...sessionActions({ ...handlers, byId, now: NOW }) };
}

beforeEach(() => {
  vi.mocked(showToast).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("treats a working or queued row as working, and every other activity as not", () => {
  expect(working(row("a", "working"))).toBe(true);
  expect(working(row("a", "queued"))).toBe(true);
  expect(working(row("a", "completed"))).toBe(false);
  expect(working(row("a", "attention"))).toBe(false);
});

it("archives the rows that are not working, labelled with how many it archived", () => {
  const idle = row("idle");
  const other = row("other");
  const busy = row("busy", "working");
  const { onApply, actions } = setup([idle, other, busy]);

  actions.archive([idle.projectId, busy.projectId, other.projectId]);

  expect(onApply).toHaveBeenCalledWith(
    [
      { kind: "change", projectId: idle.projectId, change: { kind: "archive", value: true } },
      { kind: "change", projectId: other.projectId, change: { kind: "archive", value: true } },
    ],
    { label: "Archived 2 sessions" },
  );
});

it("settles idle rows without a label, and un-settles with one", () => {
  const idle = row("idle");
  const busy = row("busy", "queued");
  const settled = row("settled");
  settled.navigation.doneAt = "2026-12-19T11:00:00.000Z";
  const { onApply, actions } = setup([idle, busy, settled]);

  actions.settle([idle.projectId, busy.projectId, settled.projectId], true);
  expect(onApply).toHaveBeenLastCalledWith(
    [{ kind: "change", projectId: idle.projectId, change: { kind: "done", value: true } }],
    { label: undefined },
  );

  actions.settle([settled.projectId, idle.projectId], false);
  expect(onApply).toHaveBeenLastCalledWith(
    [{ kind: "change", projectId: settled.projectId, change: { kind: "done", value: false } }],
    { label: "Un-settled" },
  );
});

it("snoozes only idle rows, but wakes a working one", () => {
  const busy = row("busy", "working");
  const until = "2026-12-20T09:00:00.000Z";
  const { onApply, actions } = setup([busy]);

  actions.snooze([busy.projectId], until);
  expect(onApply).not.toHaveBeenCalled();

  actions.snooze([busy.projectId], null);
  expect(onApply).toHaveBeenCalledWith(
    [{ kind: "change", projectId: busy.projectId, change: { kind: "snooze", until: null } }],
    { label: "Woken" },
  );
});

it("sends nothing for no steps, unknown ids, or a list with nowhere to send them", () => {
  const idle = row("idle");
  const { onApply, apply, rowsFor, actions } = setup([idle]);

  expect(rowsFor(["missing", idle.projectId])).toEqual([idle]);
  apply([]);
  actions.archive(["missing"]);
  expect(onApply).not.toHaveBeenCalled();

  const readOnly = setup([idle], { live: false });
  expect(() => readOnly.actions.archive([idle.projectId])).not.toThrow();
  expect(() => readOnly.actions.remove([idle.projectId])).not.toThrow();
});

it("pins, marks unread at the later of the turn's finish and its activity, and deletes by id", () => {
  const finished = row("finished");
  finished.activityAt = "2026-12-19T11:00:00.000Z";
  finished.turnFinishedAt = "2026-12-19T11:30:00.000Z";
  const { onApply, onDelete, actions } = setup([finished]);

  actions.pin(finished, true);
  expect(onApply).toHaveBeenLastCalledWith(
    [{ kind: "change", projectId: finished.projectId, change: { kind: "pin", pinned: true } }],
    { label: "Pinned" },
  );

  actions.markUnread(finished, true);
  expect(onApply).toHaveBeenLastCalledWith([
    {
      kind: "change",
      projectId: finished.projectId,
      change: { kind: "read", at: "2026-12-19T11:30:00.000Z", unread: true },
    },
  ]);

  actions.remove(["a", "b"]);
  expect(onDelete.mock.calls).toEqual([["a"], ["b"]]);
});

it("says what it copied, or that it could not", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { actions } = setup([]);

  await actions.copy("nap/header", "Branch");
  expect(showToast).toHaveBeenLastCalledWith({ title: "Branch copied", description: "nap/header" });

  writeText.mockRejectedValueOnce(new Error("denied"));
  await actions.copy("nap/header", "Branch");
  expect(showToast).toHaveBeenLastCalledWith({
    title: "Could not copy",
    description: "Check clipboard access and try again.",
    tone: "error",
  });
});
