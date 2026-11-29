import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SessionList } from "./session-list.tsx";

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
  activity: "completed",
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
it("shows truthful activity, preserves the selected row through filtering, and offers keyboard reorder", () => {
  const a = row("Fix header");
  const b = row("Add menu");
  a.navigation.position = 0;
  b.navigation.position = 1;
  const apply = vi.fn(async () => true);
  const view = render(
    <SessionList
      sessions={[a, b]}
      activeProjectId={a.projectId}
      query=""
      repository=""
      onApply={apply}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText("Working")).toBeNull();
  fireEvent.contextMenu(screen.getByRole("link", { name: /Fix header/ }));
  const menu = screen.getByRole("menu", { name: "Actions for Fix header" });
  expect(within(menu).queryByRole("menuitem", { name: "Move up" })).toBeNull();
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Move down" }));
  expect(apply).toHaveBeenCalledWith([
    { kind: "reorder", section: "active", projectIds: [b.projectId, a.projectId] },
  ]);
  view.rerender(
    <SessionList
      sessions={[a, b]}
      activeProjectId={a.projectId}
      query="unmatched"
      repository=""
      onApply={apply}
    />,
  );
  expect(screen.getByRole("link", { name: /Fix header/ })).toHaveAttribute("aria-current", "page");
});

it("keeps the current session visible without opening its shelf, persists expansion, and pages settled rows", () => {
  localStorage.clear();
  const sessions = Array.from({ length: 38 }, (_, index) => ({
    ...row(`Settled ${index}`),
    navigation: NavigationSchema.parse({
      doneAt: new Date(Date.now() - index * 1000).toISOString(),
    }),
  }));
  const props = {
    sessions,
    activeProjectId: sessions[37]?.projectId,
    query: "",
    repository: "",
    ownerId: "shelf-reader",
  };
  const view = render(<SessionList {...props} />);
  const shelf = screen.getByRole("button", { name: "Settled (38)" });
  expect(shelf).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByRole("link")).toHaveLength(1);
  expect(screen.getByRole("link", { name: /Settled 37/ })).toHaveAttribute("aria-current", "page");
  fireEvent.click(shelf);
  expect(screen.getAllByRole("link")).toHaveLength(11);
  fireEvent.click(screen.getByRole("button", { name: "Show 25 more" }));
  expect(screen.getAllByRole("link")).toHaveLength(36);
  fireEvent.click(screen.getByRole("button", { name: "Show 25 more" }));
  expect(screen.getAllByRole("link")).toHaveLength(38);
  expect(screen.queryByRole("button", { name: "Show 25 more" })).toBeNull();
  view.unmount();
  render(<SessionList {...props} />);
  expect(screen.getByRole("button", { name: "Settled (38)" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  localStorage.clear();
});

it("omits archived sessions even if selected, and filters Scratch as a source", () => {
  const archived = {
    ...row("Archived work"),
    navigation: NavigationSchema.parse({ archivedAt: new Date().toISOString() }),
  };
  const scratch = { ...row("Sketch an idea"), repository: null };
  render(
    <SessionList
      sessions={[archived, scratch, row("Repository work")]}
      activeProjectId={archived.projectId}
      query=""
      repository="scratch"
    />,
  );
  expect(screen.queryByRole("link", { name: /Archived work/ })).toBeNull();
  expect(screen.queryByRole("link", { name: /Repository work/ })).toBeNull();
  expect(screen.getByRole("link", { name: /Sketch an idea/ })).toBeInTheDocument();
});

it("snoozes with a preset, settles, and edits a title inline without following its link", () => {
  vi.useFakeTimers();
  try {
    const session = row("Fix header");
    const apply = vi.fn(async () => true);
    const onRename = vi.fn();
    render(
      <SessionList
        sessions={[session]}
        query=""
        repository=""
        onApply={apply}
        onRename={onRename}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Snooze Fix header" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /In 1 hour/ }));
    expect(apply).toHaveBeenLastCalledWith(
      [
        {
          kind: "change",
          projectId: session.projectId,
          change: { kind: "snooze", until: new Date(Date.now() + 3600000).toISOString() },
        },
      ],
      { label: "Snoozed" },
    );
    fireEvent.click(screen.getByRole("button", { name: "Settle Fix header" }));
    expect(apply).toHaveBeenLastCalledWith(
      [{ kind: "change", projectId: session.projectId, change: { kind: "done", value: true } }],
      { label: undefined },
    );
    const link = screen.getByRole("link", { name: /Fix header/ });
    // The first click of a double-click has gone wherever it goes; the second is not followed.
    expect(fireEvent.click(link, { detail: 2 })).toBe(false);
    fireEvent.doubleClick(link);
    vi.advanceTimersByTime(350);
    const input = screen.getByRole("textbox", { name: "Session name" });
    fireEvent.change(input, { target: { value: "Updated title" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRename).toHaveBeenCalledExactlyOnceWith(session.projectId, "Updated title");
    fireEvent.doubleClick(screen.getByRole("link", { name: /Fix header/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Session name" }), {
      target: { value: "Discard this" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Session name" }), { key: "Escape" });
    expect(onRename).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("draws a finished session with feedback waiting as unread with its count, not Failed", () => {
  const finished = new Date().toISOString();
  const reviewed = {
    ...row("Reviewed"),
    activity: "completed" as const,
    activityAt: finished,
    turnFinishedAt: finished,
    pendingFeedback: 2,
  };
  const failed = { ...row("Broken"), activity: "attention" as const, pendingFeedback: 1 };
  render(<SessionList sessions={[reviewed, failed]} query="" repository="" />);
  const finishedRow = within(screen.getByRole("link", { name: /Reviewed/ }));
  expect(finishedRow.getByRole("status")).toHaveTextContent("Unread");
  expect(finishedRow.getByText("2 feedback")).toBeInTheDocument();
  const failedRow = within(screen.getByRole("link", { name: /Broken/ }));
  expect(failedRow.getByRole("status")).toHaveTextContent("Failed");
  expect(failedRow.getByText("1 feedback")).toBeInTheDocument();
});

it("shows working and failed states, and the unread dot only until completion has been read", () => {
  const work = {
    ...row("Building"),
    activity: "working" as const,
    requestedAt: new Date().toISOString(),
    runStartedAt: new Date().toISOString(),
  };
  const queued = { ...row("Waiting"), activity: "queued" as const };
  const failed = { ...row("Broken"), activity: "attention" as const };
  const finished = new Date().toISOString();
  const done = { ...row("Finished"), activityAt: finished, turnFinishedAt: finished };
  const view = render(
    <SessionList sessions={[work, queued, failed, done]} query="" repository="" />,
  );
  expect(screen.getAllByRole("status").map((element) => element.textContent)).toEqual(
    expect.arrayContaining(["Working", "Queued", "Failed", "Unread"]),
  );
  // The dot itself, beside the label a screen reader hears: info blue, 6px, round.
  const unread = screen.getAllByRole("status").find((element) => element.textContent === "Unread");
  expect(unread?.querySelector("[aria-hidden]")).toHaveClass("size-1.5", "rounded-full", "bg-info");

  view.rerender(
    <SessionList
      sessions={[{ ...done, navigation: NavigationSchema.parse({ readAt: done.activityAt }) }]}
      query=""
      repository=""
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
});

it("draws no clock on a queued card, and times a working one from its claim", async () => {
  vi.useFakeTimers();
  try {
    const now = new Date("2026-11-09T12:00:00.000Z");
    vi.setSystemTime(now);
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();
    // Admitted ten minutes ago and claimed 42 seconds ago: the clock is the run, not the wait.
    const work = {
      ...row("Building"),
      activity: "working" as const,
      requestedAt: ago(600),
      runStartedAt: ago(42),
    };
    const queued = { ...row("Waiting"), activity: "queued" as const, requestedAt: ago(300) };
    render(<SessionList sessions={[work, queued]} query="" repository="" />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const slot = (label: string) =>
      screen.getAllByRole("status").find((element) => element.textContent === label)?.parentElement
        ?.textContent;
    expect(slot("Queued")).toBe("Queued");
    expect(slot("Working")).toBe("Working42s");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(slot("Working")).toBe("Working45s");
    expect(slot("Queued")).toBe("Queued");
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the branch off the card, in its tooltip and its menu's Copy", () => {
  const generated = {
    ...row("Generated branch"),
    branch: "nap/7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5",
  };
  const named = { ...row("Named branch"), branch: "feat/pricing-table" };
  render(
    <SessionList
      sessions={[generated, named]}
      activeProjectId={undefined}
      query=""
      repository=""
      onApply={async () => true}
    />,
  );
  for (const session of [generated, named]) {
    const card = screen.getByRole("link", { name: new RegExp(session.name) });
    expect(card).not.toHaveTextContent(session.branch);
    expect(card).toHaveAttribute("title", expect.stringContaining(session.branch));
  }
  fireEvent.contextMenu(screen.getByRole("link", { name: /Generated branch/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
  expect(screen.getByRole("menuitem", { name: "Branch" })).toBeInTheDocument();
});
