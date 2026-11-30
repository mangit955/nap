import type { ProjectSummaryPayload } from "@nap/shared/projects-protocol";
import { NavigationSchema } from "@nap/shared/session-navigation";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { rememberedKey } from "../api/remembered-reads.ts";
import { GITHUB_API_URL } from "../github/request.ts";
import { sessionLists } from "../projects/known-projects.ts";
import { PROJECT_ID, SESSION_ID } from "../testing/events.ts";

const navigate = vi.fn();
/** The address bar: inside the workspace unless a test moves it. */
let pathname = `/p/${PROJECT_ID}`;
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navigate, replace: navigate, refresh: vi.fn() }),
  usePathname: () => pathname,
}));
vi.mock("../auth/client.ts", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { name: "Reader", email: "reader@example.test", isAnonymous: false } },
    }),
    signOut: vi.fn(),
  },
}));

const { SessionSidebar } = await import("./session-sidebar.tsx");
const { useWorkspaceEntry } = await import("./workspace-entry.ts");

/** What the frame hands the sidebar, beside the props a test is about. */
const frame = {
  user: { id: "reader", name: "Reader", email: "reader@example.test", isAnonymous: false },
  onApiKey: () => {},
  keyHint: undefined,
  onNewProject: () => {},
  signingOut: false,
  onSigningOut: () => {},
} as unknown as Omit<Parameters<typeof SessionSidebar>[0], "projectId">;
// The rows' drag layer is a lazy import that swaps their shell, and so remounts them, if it lands
// after they are drawn (`session-list.tsx`). Loaded up front, so a row a test has found is never
// replaced under it by an import that happened to resolve a microtask later.
await (await import("../dashboard/session-list.tsx")).preloadDrag();
const OTHER_PROJECT = "4e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});
/** Where a switch went: by the history API, not the router — see `SessionSidebar`. */
let switched: MockInstance<History["pushState"]>;
beforeEach(() => {
  vi.clearAllMocks();
  switched = vi.spyOn(window.history, "pushState").mockImplementation(() => {});
  pathname = `/p/${PROJECT_ID}`;
});
afterEach(() => {
  vi.unstubAllGlobals();
  switched.mockRestore();
});

function server(deleteStatus: number) {
  let projects: ProjectSummaryPayload[] = [
    {
      projectId: PROJECT_ID,
      name: "Current app",
      status: "ready",
      sandboxId: "sbx_active",
      updatedAt: "2026-08-09T12:00:00.000Z",
      sessionIds: [SESSION_ID],
    },
    {
      projectId: OTHER_PROJECT,
      name: "Other app",
      status: "ready",
      sandboxId: null,
      updatedAt: "2026-08-09T11:00:00.000Z",
      sessionIds: [],
    },
  ];
  const deleted: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/sessions")
      return Response.json({
        sessions: projects.map((row) => ({
          ...row,
          createdAt: row.updatedAt,
          navigation: NavigationSchema.parse({}),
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
        })),
        next: null,
      });
    if (init?.method === "DELETE") {
      deleted.push(path);
      if (deleteStatus !== 200)
        return Response.json(
          { error: "a turn is running in this project" },
          { status: deleteStatus },
        );
      projects = projects.filter((project) => path !== `/projects/${project.projectId}`);
      return Response.json({ deleted: true });
    }
    return Response.json({ configured: false });
  });
  return { deleted };
}

async function remove(name: string) {
  fireEvent.contextMenu(await screen.findByRole("link", { name: new RegExp(name) }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  const dialog = screen.getByRole("dialog", { name: "Delete session?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
}

describe("deleting workspace sessions", () => {
  it("leaves the deleted active project for the dashboard after a successful response", async () => {
    const api = server(200);
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);
    await remove("Current app");
    await waitFor(() => expect(api.deleted).toEqual([`/projects/${PROJECT_ID}`]));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("keeps the active workspace when deletion is refused and shows why", async () => {
    server(409);
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);
    await remove("Current app");
    expect(await screen.findByRole("alert")).toHaveTextContent("a turn is running in this project");
    expect(navigate).not.toHaveBeenCalled();
    // Drawn gone at once, and drawn back once the server refused.
    expect(screen.getByRole("link", { name: /Current app/ })).toBeInTheDocument();
  });

  it("keeps the active workspace when a different project is deleted", async () => {
    const api = server(200);
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);
    await remove("Other app");
    await waitFor(() => expect(screen.queryByRole("link", { name: /Other app/ })).toBeNull());
    await waitFor(() => expect(api.deleted).toEqual([`/projects/${OTHER_PROJECT}`]));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: /Current app/ })).toBeInTheDocument();
  });
});

describe("opening a session", () => {
  it("acknowledges a Woke session's wake as well as its activity, so it stops saying Woke", async () => {
    const earlier = new Date(Date.now() - 60 * 60_000).toISOString();
    const snoozedUntil = new Date(Date.now() - 5 * 60_000).toISOString();
    const patches: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/sessions")
          return Response.json({
            sessions: [
              {
                projectId: PROJECT_ID,
                name: "Current app",
                status: "ready",
                sandboxId: null,
                updatedAt: earlier,
                createdAt: earlier,
                sessionIds: [SESSION_ID],
                navigation: NavigationSchema.parse({ snoozedUntil, readAt: earlier }),
                revision: 3,
                activity: "completed",
                activityAt: earlier,
                requestedAt: earlier,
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
            ],
            next: null,
          });
        if (init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return Response.json({
            navigation: NavigationSchema.parse({ snoozedUntil, readAt: snoozedUntil }),
            revision: 4,
          });
        }
        return Response.json({ configured: false });
      }),
    );
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);
    await waitFor(() =>
      expect(patches).toEqual([
        { revision: 3, change: { kind: "read", at: snoozedUntil, unread: false } },
      ]),
    );
  });
});

describe("marking the open session read", () => {
  it("waits for this visit's own list before writing, not the remembered one", async () => {
    const earlier = new Date(Date.now() - 60 * 60_000).toISOString();
    const row = (revision: number) => ({
      projectId: PROJECT_ID,
      name: "Current app",
      status: "ready" as const,
      sandboxId: null,
      updatedAt: earlier,
      createdAt: earlier,
      sessionIds: [SESSION_ID],
      navigation: NavigationSchema.parse({}),
      revision,
      activity: "completed" as const,
      activityAt: earlier,
      requestedAt: earlier,
      repository: null,
      branch: null,
      pullRequest: null,
      pendingFeedback: 0,
      runStartedAt: null,
      // Finished and never read: the open session is marked read on arrival.
      turnFinishedAt: earlier,
      diff: null,
      model: null,
      titling: false,
    });
    // Remembered at revision 2; another tab has since pinned it, so the server holds 3.
    sessionLists.put(rememberedKey(frame.user.id, GITHUB_API_URL), [row(2)]);
    const patches: { revision: number }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/sessions") return Response.json({ sessions: [row(3)], next: null });
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body));
          patches.push(body);
          if (body.revision !== 3)
            return Response.json({ error: "This session changed." }, { status: 409 });
          return Response.json({
            navigation: NavigationSchema.parse({ readAt: earlier }),
            revision: 4,
          });
        }
        return Response.json({ configured: false });
      }),
    );
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);
    // Drawn from what was remembered, before the server answered.
    expect(screen.getByRole("link", { name: /Current app/ })).toBeVisible();
    await waitFor(() => expect(patches.map((patch) => patch.revision)).toEqual([3]));
  });
});

describe("switching to another project", () => {
  // jsdom cannot load a document, so a click it did not prevent is one the browser would have
  // followed with a full reload — which is the regression these exist to catch.
  async function otherLink() {
    return screen.findByRole("link", { name: /Other app/ });
  }

  it("navigates client-side on the first click, without waiting to see if a second follows", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      server(200);
      const onNavigate = vi.fn();
      render(<SessionSidebar {...frame} projectId={PROJECT_ID} onNavigate={onNavigate} />);
      vi.useRealTimers();
      const link = await otherLink();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      expect(fireEvent.click(link, { detail: 1 })).toBe(false);

      expect(switched).toHaveBeenCalledExactlyOnceWith(null, "", `/p/${OTHER_PROJECT}`);
      // Not through the router, which would fetch the page from the server first.
      expect(navigate).not.toHaveBeenCalled();
      expect(onNavigate).toHaveBeenCalledOnce();
      // Nothing left to replay the click a moment later.
      vi.advanceTimersByTime(1_000);
      expect(switched).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("navigates client-side on keyboard activation", async () => {
    server(200);
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);

    expect(fireEvent.click(await otherLink(), { detail: 0 })).toBe(false);

    expect(switched).toHaveBeenCalledExactlyOnceWith(null, "", `/p/${OTHER_PROJECT}`);
  });

  // A modified click is never a switch: ⌘/Ctrl and Shift select rows in the list, and anything
  // the list does not claim is the browser's to open elsewhere.
  it.each(["metaKey", "ctrlKey", "shiftKey", "altKey"])(
    "does not switch projects on a %s click",
    async (modifier) => {
      server(200);
      render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);

      fireEvent.click(await otherLink(), { detail: 1, [modifier]: true });

      expect(switched).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it("leaves an Alt-click to the browser", async () => {
    server(200);
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} />);

    expect(fireEvent.click(await otherLink(), { detail: 1, altKey: true })).toBe(true);

    expect(switched).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not navigate to the project already open", async () => {
    server(200);
    const onNavigate = vi.fn();
    render(<SessionSidebar {...frame} projectId={PROJECT_ID} onNavigate={onNavigate} />);

    fireEvent.click(await screen.findByRole("link", { name: /Current app/ }), { detail: 1 });

    expect(switched).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledOnce();
  });
});

describe("opening a project from the dashboard", () => {
  /** What the workspace at `/p/new` would be told to open. */
  function EntryProbe() {
    return <output aria-label="Workspace entry">{useWorkspaceEntry().projectId}</output>;
  }

  it("goes through the router to the workspace's entry, and closes the drawer", async () => {
    // The sidebar outlives the move into the workspace now, so a phone's drawer has to be put
    // away here; and a `pushState` from the dashboard would change the address but not the page.
    pathname = "/dashboard";
    server(200);
    const onNavigate = vi.fn();
    render(<SessionSidebar {...frame} projectId={undefined} onNavigate={onNavigate} />);

    expect(
      fireEvent.click(await screen.findByRole("link", { name: /Other app/ }), { detail: 1 }),
    ).toBe(false);

    expect(navigate).toHaveBeenCalledExactlyOnceWith("/p/new");
    expect(switched).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledOnce();
    pathname = "/p/new";
    render(<EntryProbe />);
    expect(screen.getByRole("status", { name: "Workspace entry" })).toHaveTextContent(
      OTHER_PROJECT,
    );
  });
});
