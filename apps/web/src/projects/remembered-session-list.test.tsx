/**
 * The session list a screen draws on arrival: what this tab last read for the same person, at
 * once, then the server's answer. See `api/remembered-reads.ts`.
 */
import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { forgetSignedOut } from "../auth/forget-signed-out.ts";
import { navigationServer } from "../testing/navigation-server.ts";
import type { ComposerDraftStore } from "./composer-draft.ts";
import { forgetKnownProject, knownProject } from "./known-projects.ts";
import { useSessionNavigation } from "./use-session-navigation.ts";

const OWNER = "8d7a3c55-0b4e-4f7e-9f0e-1f8f3e3b6a11";
const OTHER = "1c2b9e7d-6f3a-4c55-8a0e-77b5d2c4e9f0";

const row = (name: string): SessionSummary => ({
  projectId: crypto.randomUUID(),
  name,
  status: "ready",
  sandboxId: "sandbox",
  sessionIds: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  navigation: NavigationSchema.parse({}),
  revision: 0,
  activity: "ready",
  activityAt: null,
  requestedAt: null,
  repository: "example/storefront",
  branch: null,
  pullRequest: null,
  pendingFeedback: 0,
  runStartedAt: null,
  turnFinishedAt: null,
  diff: null,
  model: null,
  titling: false,
});

/** The fake server, with every list read counted and the ability to hold reads open. */
function server(rows: SessionSummary[]) {
  const inner = navigationServer(rows);
  let reads = 0;
  let gate: Promise<void> | undefined;
  return {
    ...inner,
    reads: () => reads,
    holdReads() {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = () => {
          gate = undefined;
          resolve();
        };
      });
      return release;
    },
    fetchJson: async (url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && new URL(url).pathname === "/sessions") {
        reads += 1;
        if (gate) await gate;
      }
      return inner.fetchJson(url, init);
    },
  };
}

const BASE = "https://api.example";
const noDrafts = { clearOwner: async () => {} } as unknown as ComposerDraftStore;

function mount(fake: ReturnType<typeof server>, ownerId: string | null = OWNER) {
  return renderHook(() =>
    useSessionNavigation({
      fetchJson: fake.fetchJson,
      baseUrl: BASE,
      ownerId: ownerId ?? undefined,
    }),
  );
}

it("draws the list it last read for this person at once on the next visit, and reads it again", async () => {
  const fake = server([row("Fix header")]);
  const first = mount(fake);
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  first.unmount();

  const release = fake.holdReads();
  const again = mount(fake);
  // Before the server has answered: no loading, no empty list.
  expect(again.result.current.status).toBe("ready");
  expect(again.result.current.projects.map((item) => item.name)).toEqual(["Fix header"]);
  expect(fake.reads()).toBe(2);
  fake.edit(fake.rows()[0]?.projectId ?? "", (item) => ({ ...item, name: "Fix the header" }));
  release();
  await waitFor(() =>
    expect(again.result.current.projects.map((item) => item.name)).toEqual(["Fix the header"]),
  );
});

it("sends one read for lists that mount together", async () => {
  const fake = server([row("Fix header")]);
  const release = fake.holdReads();
  const dashboard = mount(fake);
  const sidebar = mount(fake);
  expect(fake.reads()).toBe(1);
  release();
  await waitFor(() => expect(sidebar.result.current.status).toBe("ready"));
  expect(dashboard.result.current.projects).toHaveLength(1);
  expect(fake.reads()).toBe(1);
});

it("remembers nothing for a list that does not know whose it is", async () => {
  const fake = server([row("Fix header")]);
  const first = mount(fake, null);
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  first.unmount();
  fake.holdReads();
  expect(mount(fake, null).result.current.status).toBe("loading");
});

it("never draws one person's list for another", async () => {
  const fake = server([row("Fix header")]);
  const first = mount(fake, OWNER);
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  first.unmount();
  const empty = server([]);
  empty.holdReads();
  const other = mount(empty, OTHER);
  expect(other.result.current.status).toBe("loading");
  expect(other.result.current.projects).toEqual([]);
});

it("draws nothing remembered after a sign-out, even for the same account", async () => {
  const fake = server([row("Fix header")]);
  const first = mount(fake);
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  first.unmount();
  await forgetSignedOut(OWNER, noDrafts);
  fake.holdReads();
  const again = mount(fake);
  expect(again.result.current.status).toBe("loading");
  expect(again.result.current.projects).toEqual([]);
});

it("keeps a list asked for before a sign-out and answered after it out of the next visit", async () => {
  const fake = server([row("Fix header")]);
  const release = fake.holdReads();
  const first = mount(fake);
  await forgetSignedOut(OWNER, noDrafts);
  release();
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  first.unmount();
  fake.holdReads();
  expect(mount(fake).result.current.status).toBe("loading");
});

it("draws a write the server confirmed on the next visit, not the list from before it", async () => {
  const session = row("Fix header");
  const fake = server([session]);
  const first = mount(fake);
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  // The read every write ends with is held, so only the write's own reply can say it was pinned.
  fake.holdReads();
  await act(() => first.result.current.change(session.projectId, { kind: "pin", pinned: true }));
  first.unmount();

  const again = mount(fake);
  expect(again.result.current.projects[0]?.navigation.pinned).toBe(true);
});

it("never draws a project the server says is gone", async () => {
  const kept = row("Kept");
  const gone = row("Deleted elsewhere");
  const fake = server([kept, gone]);
  const first = mount(fake);
  await waitFor(() => expect(first.result.current.projects).toHaveLength(2));
  first.unmount();
  // What a project's own read does on a 404.
  forgetKnownProject(gone.projectId);
  fake.holdReads();
  expect(mount(fake).result.current.projects.map((item) => item.name)).toEqual(["Kept"]);
});

it("takes the last person's list off screen at once when somebody else signs in under it", async () => {
  const fake = server([row("A's session")]);
  const view = renderHook(
    ({ ownerId }) => useSessionNavigation({ fetchJson: fake.fetchJson, baseUrl: BASE, ownerId }),
    { initialProps: { ownerId: OWNER } },
  );
  await waitFor(() => expect(view.result.current.projects).toHaveLength(1));
  fake.holdReads();
  view.rerender({ ownerId: OTHER });
  expect(view.result.current.status).toBe("loading");
  expect(view.result.current.projects).toEqual([]);
});

it("never draws, keeps or recalls a project gone before a list sent earlier answered", async () => {
  const kept = row("Kept");
  const gone = row("Deleted elsewhere");
  const fake = server([kept, gone]);
  const release = fake.holdReads();
  const first = mount(fake);
  // The project's own read says 404 while the list is still on its way.
  forgetKnownProject(gone.projectId);
  release();
  await waitFor(() => expect(first.result.current.status).toBe("ready"));
  expect(first.result.current.projects.map((item) => item.name)).toEqual(["Kept"]);
  expect(knownProject(gone.projectId)).toBeUndefined();
  first.unmount();
  fake.holdReads();
  // The list sent before the 404 is not kept for the next visit, which reads afresh.
  expect(mount(fake).result.current.projects.map((item) => item.name)).not.toContain(
    "Deleted elsewhere",
  );
});

it("keeps only the rows a write confirmed, never another list's older copy of the rest", async () => {
  const a = row("A");
  const b = row("B");
  const fake = server([a, b]);
  const sidebar = mount(fake);
  const dashboard = mount(fake);
  await waitFor(() => expect(dashboard.result.current.status).toBe("ready"));
  await waitFor(() => expect(sidebar.result.current.status).toBe("ready"));
  // Neither list reads again, so the sidebar's copy of B stays unpinned.
  fake.holdReads();
  await act(() => dashboard.result.current.change(b.projectId, { kind: "pin", pinned: true }));
  await act(() => sidebar.result.current.change(a.projectId, { kind: "pin", pinned: true }));
  sidebar.unmount();
  dashboard.unmount();

  const again = mount(fake);
  const pinned = (id: string) =>
    again.result.current.projects.find((item) => item.projectId === id)?.navigation.pinned;
  expect(pinned(a.projectId)).toBe(true);
  expect(pinned(b.projectId)).toBe(true);
});

it("says a remembered list is not yet this visit's own until the read answers", async () => {
  const fake = server([row("Fix header")]);
  const first = mount(fake);
  await waitFor(() => expect(first.result.current.fresh).toBe(true));
  first.unmount();
  const release = fake.holdReads();
  const again = mount(fake);
  expect(again.result.current.status).toBe("ready");
  expect(again.result.current.fresh).toBe(false);
  release();
  await waitFor(() => expect(again.result.current.fresh).toBe(true));
});

it("writes on the new person's rows, not the last person's, before their own read lands", async () => {
  const theirs = row("B's session");
  const fakeB = server([theirs]);
  const before = mount(fakeB, OTHER);
  await waitFor(() => expect(before.result.current.status).toBe("ready"));
  before.unmount();

  const fakeA = server([row("A's session")]);
  const view = renderHook(
    ({ ownerId, fetchJson }) => useSessionNavigation({ fetchJson, baseUrl: BASE, ownerId }),
    { initialProps: { ownerId: OWNER, fetchJson: fakeA.fetchJson } },
  );
  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  fakeB.holdReads();
  view.rerender({ ownerId: OTHER, fetchJson: fakeB.fetchJson });
  expect(view.result.current.projects.map((item) => item.name)).toEqual(["B's session"]);
  let saved = false;
  await act(async () => {
    saved = await view.result.current.change(theirs.projectId, { kind: "pin", pinned: true });
  });
  expect(saved).toBe(true);
  expect(fakeB.rows()[0]?.navigation.pinned).toBe(true);
});
