import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const replace = vi.fn();
const push = vi.fn();
const useSession = vi.fn();
/** The address bar: the frame reads the open project from it. See `open-project.ts`. */
let pathname = "/p";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => pathname,
}));
vi.mock("../auth/client.ts", () => ({ authClient: { useSession: () => useSession() } }));
/** How many times a sidebar has been mounted: the frame's whole point is that this stays 1. */
let sidebarMounts = 0;
vi.mock("../workspace/session-sidebar.tsx", () => ({
  SessionSidebar: ({
    projectId,
    onNewProject,
  }: {
    projectId: string | undefined;
    onNewProject: () => void;
  }) => {
    useEffect(() => {
      sidebarMounts += 1;
    }, []);
    return (
      <nav aria-label="Sessions">
        {projectId ?? "none"}
        <button type="button" onClick={onNewProject}>
          New session
        </button>
      </nav>
    );
  },
}));
// The key's state is the frame's, asked for once it mounts; nothing here is about it.
vi.mock("../account/use-api-key.ts", () => ({
  useApiKey: () => ({ state: undefined, save: vi.fn(), remove: vi.fn() }),
}));

const { AppFrame } = await import("./app-frame.tsx");
const { useNewSessionPress } = await import("./app-frame-context.ts");
const { forgetPrefetchedProject } = await import("../projects/project-prefetch.ts");
const { LiveWorkspace } = await import("../workspace/live-workspace.tsx");
const { sockets } = await import("../testing/fake-socket.ts");
const { PROJECT_ID, SESSION_ID } = await import("../testing/events.ts");

beforeEach(() => {
  vi.clearAllMocks();
  pathname = "/p";
  sidebarMounts = 0;
  forgetPrefetchedProject();
});

it("sends a visitor with no session to sign in, and draws no workspace", () => {
  useSession.mockReturnValue({ data: null, isPending: false });

  render(
    <AppFrame>
      <p>Workspace</p>
    </AppFrame>,
  );

  expect(screen.getByRole("status")).toHaveTextContent("Loading session…");
  expect(screen.queryByText("Workspace")).toBeNull();
  expect(replace).toHaveBeenCalledWith("/sign-in");
});

it("waits for the session before moving anybody", () => {
  useSession.mockReturnValue({ data: null, isPending: true });

  render(
    <AppFrame>
      <p>Workspace</p>
    </AppFrame>,
  );

  expect(replace).not.toHaveBeenCalled();
});

it("marks the project the URL names as the open one in the sidebar", () => {
  useSession.mockReturnValue({ data: { user: { id: "owner" } }, isPending: false });
  pathname = "/p/abc";

  render(
    <AppFrame>
      <p>Workspace</p>
    </AppFrame>,
  );

  expect(screen.getByRole("navigation", { name: "Sessions" })).toHaveTextContent("abc");
  expect(screen.getByText("Workspace")).toBeVisible();
});

it("asks for the project while the session is still being checked, and draws the workspace's shape", () => {
  // The two used to run one after the other: the session check, and only then the project. Each
  // is a round trip from the page's host to the API's, and nobody is helped by waiting for both.
  useSession.mockReturnValue({ data: null, isPending: true });
  pathname = "/p/abc";
  const asked: string[] = [];

  render(
    <AppFrame
      fetchJson={async (url) => {
        asked.push(url);
        return new Response("{}", { status: 200 });
      }}
    >
      <p>Workspace</p>
    </AppFrame>,
  );

  expect(asked).toEqual([expect.stringMatching(/\/projects\/abc$/)]);
  expect(screen.getByRole("status", { name: "Loading session…" })).toBeInTheDocument();
});

it("asks for nothing early once the session is known: the workspace asks for itself", () => {
  useSession.mockReturnValue({ data: { user: { id: "owner" } }, isPending: false });
  pathname = "/p/abc";
  const asked: string[] = [];

  render(
    <AppFrame
      fetchJson={async (url) => {
        asked.push(url);
        return new Response("{}", { status: 200 });
      }}
    >
      <p>Workspace</p>
    </AppFrame>,
  );

  expect(asked).toEqual([]);
});

it("opens the workspace on the answer it asked for early, without asking a second time", async () => {
  useSession.mockReturnValue({ data: null, isPending: true });
  pathname = `/p/${PROJECT_ID}`;
  const asked: string[] = [];
  const fetchJson = async (url: string) => {
    const path = new URL(url).pathname;
    asked.push(path);
    const body =
      path === `/projects/${PROJECT_ID}`
        ? {
            projectId: PROJECT_ID,
            name: "Todo app",
            status: "ready",
            sandboxId: "sbx_1",
            updatedAt: "2026-08-09T12:30:00.000Z",
            sessionIds: [SESSION_ID],
          }
        : {};
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const net = sockets();
  // A function, so the rerender below hands React a new element rather than one it can skip.
  const page = () => (
    <AppFrame fetchJson={fetchJson}>
      <LiveWorkspace fetchJson={fetchJson} createSocket={net.createSocket} />
    </AppFrame>
  );

  const view = render(page());
  // The session is still being checked, and the project is already on its way.
  expect(asked).toEqual([`/projects/${PROJECT_ID}`]);

  useSession.mockReturnValue({ data: { user: { id: "owner" } }, isPending: false });
  view.rerender(page());

  expect(
    await screen.findByRole("button", { name: /Rename this project.*Todo app/ }),
  ).toBeVisible();
  await waitFor(() => expect(net.opened).toHaveLength(1));
  expect(asked.filter((path) => path === `/projects/${PROJECT_ID}`)).toHaveLength(1);
});

it("keeps one sidebar through the dashboard, a project and back", () => {
  // The two pages are siblings under the `(app)` layout, so the page below the frame changes and
  // the frame does not: the sidebar's list, scroll and open sections are never drawn again.
  useSession.mockReturnValue({ data: { user: { id: "owner" } }, isPending: false });
  pathname = "/dashboard";
  const view = render(
    <AppFrame>
      <p>Dashboard</p>
    </AppFrame>,
  );
  const sidebar = screen.getByRole("navigation", { name: "Sessions" });

  pathname = "/p/abc";
  view.rerender(
    <AppFrame>
      <p>Workspace</p>
    </AppFrame>,
  );
  expect(screen.getByRole("navigation", { name: "Sessions" })).toHaveTextContent("abc");

  pathname = "/dashboard";
  view.rerender(
    <AppFrame>
      <p>Dashboard</p>
    </AppFrame>,
  );

  expect(screen.getByRole("navigation", { name: "Sessions" })).toBe(sidebar);
  expect(sidebarMounts).toBe(1);
  expect(screen.queryByRole("status")).toBeNull();
});

it("shows the dashboard's own wait on the dashboard while the session is checked", () => {
  useSession.mockReturnValue({ data: null, isPending: true });
  pathname = "/dashboard";

  render(
    <AppFrame>
      <p>Dashboard</p>
    </AppFrame>,
  );

  expect(screen.getByRole("status", { name: "Loading dashboard" })).toHaveTextContent(
    "Getting your workspace ready…",
  );
  expect(sidebarMounts).toBe(0);
});

/** A page that answers New session itself, the way the dashboard resets its composer. */
function Answering({ onPress }: { onPress: () => void }) {
  useNewSessionPress(onPress);
  return <p>Dashboard</p>;
}

it("hands New session to the page that claims it, and otherwise goes to the dashboard", () => {
  useSession.mockReturnValue({ data: { user: { id: "owner" } }, isPending: false });
  pathname = "/dashboard";
  const pressed = vi.fn();
  const view = render(
    <AppFrame>
      <Answering onPress={pressed} />
    </AppFrame>,
  );

  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  expect(pressed).toHaveBeenCalledOnce();
  expect(push).not.toHaveBeenCalled();

  // The dashboard gone, its claim goes with it.
  pathname = "/p/abc";
  view.rerender(
    <AppFrame>
      <p>Workspace</p>
    </AppFrame>,
  );
  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  expect(push).toHaveBeenCalledExactlyOnceWith("/dashboard");
  expect(pressed).toHaveBeenCalledOnce();
});
