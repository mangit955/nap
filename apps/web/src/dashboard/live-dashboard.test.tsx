import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceEntry } from "../workspace/workspace-entry.ts";

/**
 * What the dashboard does before it knows who is looking at it.
 *
 * The session, the router and the project list are the three things this component talks to and
 * none of them can be reached from a test, so all three are mocked at the module boundary — the
 * way `live-sign-in.test.tsx` does it.
 */

const replace = vi.fn();
const push = vi.fn();
/** What the session list holds. Empty unless a test needs a row to click. */
let listed: SessionSummary[] = [];
const useSession = vi.fn();
const useProjects = vi.fn();
const signOut = vi.fn();

const prefetch = vi.fn();
/** The address bar. The dashboard's, unless a test stands where the workspace's way in would. */
let pathname = "/dashboard";
// The composer lists repositories as it mounts, through the real fetcher unless a test passes its
// own; answered here so no test reaches the network.
vi.mock("../api/credentialed-fetch.ts", () => ({
  credentialedFetch: async () => Response.json({ configured: true, installations: [] }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, refresh: vi.fn(), prefetch }),
  usePathname: () => pathname,
}));

/** What the workspace at `/p/new` would be told to open. */
function EntryProbe() {
  return <output aria-label="Workspace entry">{useWorkspaceEntry().projectId}</output>;
}

vi.mock("../auth/client.ts", () => ({
  AFTER_SIGN_IN: "/dashboard",
  authClient: { useSession: () => useSession(), signOut: () => signOut() },
}));

vi.mock("../projects/use-session-navigation.ts", () => ({
  useSessionNavigation: () => {
    useProjects();
    return {
      projects: listed,
      status: "ready",
      actionError: undefined,
      create: vi.fn(),
      close: vi.fn(),
      search: vi.fn(async () => ({ ok: true as const, value: { results: [] } })),
      regenerateTitle: vi.fn(async () => {}),
      remove: vi.fn(),
    };
  },
}));

const { LiveDashboard: Page } = await import("./live-dashboard.tsx");
const { AppFrame } = await import("../frame/app-frame.tsx");

/** The dashboard as the `(app)` layout draws it: inside the frame that gates and holds the sidebar. */
function LiveDashboard() {
  return (
    <AppFrame>
      <Page />
    </AppFrame>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  listed = [];
  pathname = "/dashboard";
});

describe("the dashboard, before there is a session", () => {
  it("asks the server for nothing at all", () => {
    // The project list answers 401 to a caller it does not recognise, and a 401 sends the
    // browser to `/sign-in?expired=1` — which tells somebody who has never signed in that
    // their session ran out. The request has to not happen, not merely be ignored.
    useSession.mockReturnValue({ data: null, isPending: false });

    render(<LiveDashboard />);

    expect(useProjects).not.toHaveBeenCalled();
  });

  it("sends a visitor to sign in", () => {
    useSession.mockReturnValue({ data: null, isPending: false });

    render(<LiveDashboard />);

    expect(replace).toHaveBeenCalledWith("/sign-in");
  });

  it("waits for the session to resolve before moving anybody", () => {
    // A redirect fired while the session is still loading signs out everybody who arrives with
    // a perfectly good cookie.
    useSession.mockReturnValue({ data: undefined, isPending: true });

    render(<LiveDashboard />);

    expect(screen.getByRole("status", { name: "Loading dashboard" })).toBeInTheDocument();
    expect(document.querySelector(".nap-spin")).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    expect(useProjects).not.toHaveBeenCalled();
  });

  it("draws the page once there is somebody to draw it for", () => {
    useSession.mockReturnValue({
      data: {
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Manas Raghuwanshi",
          email: "manas@example.com",
        },
      },
      isPending: false,
    });

    render(<LiveDashboard />);

    expect(screen.getByRole("heading", { name: "nap" })).toBeInTheDocument();
    expect(useProjects).toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("signing out", () => {
  beforeEach(() => {
    useSession.mockReturnValue({
      data: {
        user: {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Manas Raghuwanshi",
          email: "manas@example.com",
        },
      },
      isPending: false,
    });
  });

  /** Behind the account menu now, which every case here has to open first. */
  function openAccountMenu() {
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  }

  function signOutButton() {
    return screen.getByRole("menuitem", { name: "Sign out" });
  }

  it("marks the rail busy from the press, not from the answer", async () => {
    // A promise that never settles, which is the state being asserted: between the click and
    // the server's reply nothing else on this page changes, so if the mark waited for the
    // answer there would be no feedback during the only part that takes time.
    signOut.mockReturnValue(new Promise(() => {}));
    render(<LiveDashboard />);

    openAccountMenu();
    fireEvent.click(signOutButton());

    await vi.waitFor(() => expect(signOutButton()).toHaveAttribute("aria-busy", "true"));
    expect(signOutButton()).toBeDisabled();
  });

  it("lands on the front page, still held down", async () => {
    // Released before the redirect, the button invites a second press on a page already on its
    // way out — a second sign-out against a session that no longer exists.
    signOut.mockResolvedValue({});
    render(<LiveDashboard />);

    openAccountMenu();
    fireEvent.click(signOutButton());

    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(signOutButton()).toBeDisabled();
  });

  it("hands the button back when the server cannot be reached", async () => {
    // The failure the sign-in form documents, in the other direction: a sign-out that never
    // reached the server has not happened, and the person is still inside the session. Left
    // spinning, the rail says otherwise and there is nothing to press to try again.
    signOut.mockRejectedValue(new Error("offline"));
    render(<LiveDashboard />);

    openAccountMenu();
    fireEvent.click(signOutButton());

    await vi.waitFor(() => expect(signOutButton()).toBeEnabled());
    expect(replace).not.toHaveBeenCalledWith("/");
  });
});

it("wires the dashboard header toggle to a focused draft details popover", () => {
  useSession.mockReturnValue({
    data: { user: { id: "00000000-0000-4000-8000-000000000001", name: "Manas" } },
    isPending: false,
  });
  render(<LiveDashboard />);
  const toggle = screen.getByRole("button", { name: "Toggle thread details panel" });
  fireEvent.click(toggle);
  const card = screen.getByRole("dialog", { name: "Thread details" });
  expect(card).toHaveFocus();
  expect(toggle).toHaveAttribute("aria-controls", card.id);
  expect(screen.getByRole("button", { name: "Open in Browser" })).toBeDisabled();
  fireEvent.keyDown(card, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Thread details" })).toBeNull();
  expect(toggle).toHaveFocus();
});

it("opens a project from the sidebar client-side, on the first click", () => {
  // A plain link would load a new document: auth, the list and the project fetched again.
  const at = "2026-10-23T00:00:00.000Z";
  listed = [
    {
      projectId: "5e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192",
      name: "Kanban board",
      status: "ready",
      sandboxId: null,
      sessionIds: [],
      createdAt: at,
      updatedAt: at,
      navigation: NavigationSchema.parse({}),
      revision: 0,
      activity: "completed",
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
    },
  ];
  useSession.mockReturnValue({
    data: { user: { id: "00000000-0000-4000-8000-000000000001", name: "Manas" } },
    isPending: false,
  });
  render(<LiveDashboard />);
  // The workspace's static address, fetched ahead so that the click below costs no page request.
  expect(prefetch).toHaveBeenCalledWith("/p/new");

  const link = screen.getByRole("link", { name: /Kanban board/ });
  // Still a real link to the project, for a new tab, a copied address and a middle click.
  expect(link).toHaveAttribute("href", "/p/5e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192");
  expect(fireEvent.click(link, { detail: 1 })).toBe(false);

  // Not `/p/<id>`, a dynamic route Next would fetch from the server first: the prefetched entry,
  // told which project to show.
  expect(push).toHaveBeenCalledExactlyOnceWith("/p/new");
  pathname = "/p/new";
  render(<EntryProbe />);
  expect(screen.getByRole("status", { name: "Workspace entry" })).toHaveTextContent(
    "5e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192",
  );
});
