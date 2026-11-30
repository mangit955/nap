import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ArchivedSessions, ArchivedSessionsPage } from "./archived-sessions.tsx";
import { SettingsOwner } from "./settings-owner.tsx";

it("lists only archived sessions and restores through navigation", () => {
  const archived: SessionSummary = {
    projectId: "archived",
    name: "Old work",
    status: "ready",
    sandboxId: null,
    sessionIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    navigation: NavigationSchema.parse({ archivedAt: new Date().toISOString() }),
    revision: 0,
    activity: "ready",
    activityAt: null,
    requestedAt: null,
    repository: null,
    branch: null,
    pullRequest: null,
    pendingFeedback: 0,
    runStartedAt: null,
    turnFinishedAt: null,
    diff: null,
    model: null,
    titling: false,
  };
  const live = {
    ...archived,
    projectId: "active",
    name: "Current work",
    navigation: NavigationSchema.parse({}),
  };
  const restore = vi.fn();
  const view = render(<ArchivedSessions sessions={[archived, live]} onRestore={restore} />);
  expect(screen.queryByRole("link", { name: "Current work" })).toBeNull();
  expect(screen.getByRole("link", { name: "Old work" })).toHaveAttribute("href", "/p/archived");
  fireEvent.click(screen.getByRole("button", { name: "Restore Old work" }));
  expect(restore).toHaveBeenCalledWith("archived");
  view.rerender(
    <ArchivedSessions
      sessions={[{ ...archived, navigation: NavigationSchema.parse({}) }, live]}
      onRestore={restore}
    />,
  );
  expect(screen.getByText("No archived sessions.")).toBeInTheDocument();
});

it("draws the archived list it last read for this person at once on the next visit", async () => {
  const at = new Date().toISOString();
  const archived = {
    projectId: "0d2c7a51-3b9e-4f6a-8c1d-2e3f4a5b6c7d",
    name: "Old work",
    status: "ready",
    sandboxId: null,
    sessionIds: [],
    createdAt: at,
    updatedAt: at,
    navigation: NavigationSchema.parse({ archivedAt: at }),
    revision: 0,
    activity: "ready",
    activityAt: null,
    requestedAt: null,
    repository: null,
    branch: null,
    pullRequest: null,
    pendingFeedback: 0,
    runStartedAt: null,
    turnFinishedAt: null,
    diff: null,
    model: null,
    titling: false,
  };
  let answered = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (new URL(url).pathname !== "/sessions") return Response.json({});
      // The first visit's read answers; the second visit's never does.
      if (answered) return new Promise<Response>(() => {});
      answered = true;
      return Response.json({ sessions: [archived], next: null });
    }),
  );
  const page = (
    <SettingsOwner id="8d7a3c55-0b4e-4f7e-9f0e-1f8f3e3b6a11">
      <ArchivedSessionsPage />
    </SettingsOwner>
  );
  const first = render(page);
  await waitFor(() => expect(screen.getByText("Old work")).toBeVisible());
  first.unmount();
  render(page);
  expect(screen.queryByText("Loading archived sessions…")).toBeNull();
  expect(screen.getByText("Old work")).toBeVisible();
  vi.unstubAllGlobals();
});
