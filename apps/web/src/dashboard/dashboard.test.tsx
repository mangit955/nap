import { NavigationSchema, type SessionSummary } from "@nap/shared/session-navigation";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { showToast } from "../ui/toasts.ts";
import { Dashboard } from "./dashboard.tsx";
import { SessionList } from "./session-list.tsx";
import { Sidebar } from "./sidebar.tsx";

/**
 * The frame: a rail on the left, with scrolling confined to the content column rather than the
 * full dashboard page.
 *
 * Structural only, so it can be mounted without a session, a router or a network — the same
 * split `landing.tsx` and every pane in the workspace use.
 */

function show(fading = false) {
  render(
    <Dashboard
      fading={fading}
      sidebar={<nav aria-label="Dashboard">rail</nav>}
      hero={<p>greeting</p>}
      grid={<p>projects</p>}
    />,
  );
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});

const portfolio: SessionSummary = {
  projectId: "00000000-0000-4000-8000-000000000001",
  name: "Portfolio",
  status: "ready",
  sandboxId: "sandbox",
  sessionIds: [],
  createdAt: "2026-10-23T00:00:00.000Z",
  updatedAt: "2026-10-23T00:00:00.000Z",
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
};

/** The mobile drawer open on one session, with that session's context menu open over it. */
function openSessionActions() {
  render(
    <Dashboard
      sidebar={
        <nav aria-label="Sessions">
          <SessionList
            sessions={[portfolio]}
            query=""
            repository=""
            onApply={vi.fn(async () => true)}
            onRename={vi.fn()}
            onClose={vi.fn()}
            onDelete={vi.fn()}
          />
        </nav>
      }
      hero={<button type="button">Composer</button>}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
  // A touch screen's way in: it has no right-click.
  fireEvent.click(screen.getByRole("button", { name: "More actions for Portfolio" }));
  return screen.getByRole("menu", { name: "Actions for Portfolio" });
}

it("keeps the context menu's arrow keys to the menu, and Tab leaves it for the row", () => {
  openSessionActions();
  expect(screen.getByRole("menuitem", { name: "Pin" })).toHaveFocus();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" });
  expect(screen.getByRole("menuitem", { name: "Settle" })).toHaveFocus();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByRole("link", { name: /Portfolio/ })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Close sessions" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

it("closes the session action menu before the mobile drawer on Escape", () => {
  openSessionActions();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Close sessions" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(screen.getByRole("link", { name: /Portfolio/ })).toHaveFocus();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Open sessions" })).toHaveFocus();
});

// The toasts live outside the drawer, and the drawer's Tab trap would pull focus straight back from
// a toast's Open or Dismiss to the rows (F6 is how a keyboard reaches the toasts at all).
it("leaves a toast's keys to the toast while mobile sessions stays open", async () => {
  // jsdom lays nothing out, and the trap skips anything with no box: without one it would find
  // no targets and let Tab pass whatever it was told about the toasts.
  const rects = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue(
      Object.assign([new DOMRect(0, 0, 100, 30)], { item: () => new DOMRect(0, 0, 100, 30) }),
    );
  openSessionActions();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  act(() =>
    showToast({
      title: "Session finished",
      tone: "finished",
      action: { label: "Open", onClick: vi.fn() },
    }),
  );
  const open = await screen.findByRole("button", { name: "Open" });
  open.focus();
  expect(fireEvent.keyDown(open, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(open, { key: "Escape" })).toBe(true);
  expect(screen.getByRole("button", { name: "Close sessions" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  rects.mockRestore();
});

it("leaves the delete dialog's keys to the dialog while mobile sessions stays open", () => {
  openSessionActions();
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  const dialog = screen.getByRole("dialog", { name: "Delete session?" });
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  cancel.focus();
  expect(fireEvent.keyDown(cancel, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(cancel, { key: "Escape" })).toBe(true);
  expect(screen.getByRole("button", { name: "Close sessions" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

describe("the dashboard frame", () => {
  it("puts the rail and the page in two landmarks a reader can move between", () => {
    show();

    expect(screen.getByRole("navigation", { name: /dashboard/i })).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("renders the hero above the grid inside the main column", () => {
    show();

    const main = screen.getByRole("main");
    expect(main).toHaveTextContent("greeting");
    expect(main).toHaveTextContent("projects");
    // The rail is beside the page, not inside it: a nav nested in `main` is not a landmark
    // anybody can skip to.
    expect(main).not.toHaveTextContent("rail");
  });

  it("keeps page overflow clipped while the content column remains the scroll region", () => {
    show();

    expect(screen.getByRole("main")).toHaveClass("overflow-y-auto");
    expect(screen.getByRole("main")).toHaveClass("nap-scroll-hidden");
    expect(screen.getByRole("main").parentElement).toHaveClass("overflow-hidden");
  });

  it("fades the frame while signing out", () => {
    show(true);

    const frame = screen.getByRole("main").parentElement;
    expect(frame).toHaveAttribute("data-signing-out", "true");
    expect(frame).toHaveClass("opacity-60");
    expect(frame).toHaveAttribute("aria-busy", "true");
  });
});

it("collapses and restores the sidebar without leaving the dashboard", () => {
  show();
  const frame = screen.getByRole("main").parentElement;
  fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  expect(frame).toHaveAttribute("data-sidebar-collapsed", "true");
  fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
  expect(frame).toHaveAttribute("data-sidebar-collapsed", "false");
});

it("dismisses mobile navigation from the backdrop", () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
  expect(screen.getByRole("button", { name: "Close sessions" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  fireEvent.click(screen.getByRole("button", { name: "Close navigation" }));
  expect(screen.getByRole("button", { name: "Open sessions" })).toHaveFocus();
});

function interactiveSidebar(onNewProject = vi.fn()) {
  return (
    <Sidebar
      name="Reader"
      email={undefined}
      recents={[]}
      onNewProject={onNewProject}
      onApiKey={() => {}}
      keyHint={undefined}
      onSignOut={() => {}}
    />
  );
}

it("moves focus into mobile sessions and Escape immediately returns it to the trigger", () => {
  render(
    <Dashboard sidebar={interactiveSidebar()} hero={<button type="button">Composer</button>} />,
  );
  const trigger = screen.getByRole("button", { name: "Open sessions" });
  trigger.focus();
  fireEvent.click(trigger);
  expect(screen.getByRole("link", { name: "nap dashboard" })).toHaveFocus();
  expect(screen.getByRole("main", { hidden: true })).toHaveAttribute("inert");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Open sessions" })).toHaveFocus();
  expect(screen.getByRole("main")).not.toHaveAttribute("inert");
});

it("closes mobile sessions when New session is chosen", () => {
  const onNewProject = vi.fn();
  render(<Dashboard sidebar={interactiveSidebar(onNewProject)} hero={<p>Composer</p>} />);
  fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
  fireEvent.click(screen.getAllByRole("button", { name: "New session" })[0]!);
  expect(onNewProject).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Open sessions" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

it("keeps mobile sessions open when an earlier document listener consumes Escape", () => {
  const consumeEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
  };
  // Next delegates React events to document, where stopPropagation leaves later listeners alive.
  document.addEventListener("keydown", consumeEscape, { once: true });
  try {
    render(<Dashboard sidebar={interactiveSidebar()} hero={<p>Composer</p>} />);
    const trigger = screen.getByRole("button", { name: "Open sessions" });
    fireEvent.click(trigger);
    const link = screen.getByRole("link", { name: "nap dashboard" });
    expect(link).toHaveFocus();

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(link, escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(link).toHaveFocus();
    expect(screen.getByRole("main", { hidden: true })).toHaveAttribute("inert");

    fireEvent.keyDown(link, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
    expect(screen.getByRole("main")).not.toHaveAttribute("inert");
  } finally {
    document.removeEventListener("keydown", consumeEscape);
  }
});

it("includes source filter and Settings in the real mobile sidebar's Tab order", () => {
  const rects = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue(
      Object.assign([new DOMRect(0, 0, 100, 30)], { item: () => new DOMRect(0, 0, 100, 30) }),
    );
  try {
    render(<Dashboard sidebar={interactiveSidebar()} hero={<p>Composer</p>} />);
    fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
    const reached = new Set<Element | null>();
    for (let index = 0; index < 30; index++) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
      reached.add(document.activeElement);
    }
    expect(reached.has(screen.getByRole("button", { name: "Filter by source" }))).toBe(true);
    expect(reached.has(screen.getByRole("button", { name: "Settings" }))).toBe(true);
    expect(reached.has(screen.getByRole("button", { name: "Close sessions" }))).toBe(true);
  } finally {
    rects.mockRestore();
  }
});

it("resizes the shared sidebar by keyboard and restores its width", () => {
  localStorage.clear();
  const view = render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
  const handle = screen.getByRole("separator", { name: "Sidebar width" });
  expect(handle).toHaveAttribute("aria-valuenow", "256");
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  expect(handle).toHaveAttribute("aria-valuenow", "272");
  view.unmount();
  render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
  expect(screen.getByRole("separator", { name: "Sidebar width" })).toHaveAttribute(
    "aria-valuenow",
    "272",
  );
  localStorage.clear();
});

it("hides thread controls under the mobile sessions drawer and restores them on close", () => {
  render(
    <Dashboard
      sidebar={<nav aria-label="Sessions">Sessions</nav>}
      hero={<p>Composer</p>}
      details={<button type="button">Toggle thread details panel</button>}
    />,
  );
  const toggle = screen.getByRole("button", { name: "Toggle thread details panel" });
  fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
  expect(screen.queryByRole("button", { name: "Toggle thread details panel" })).toBeNull();
  expect(toggle.closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close sessions" }));
  expect(screen.getByRole("button", { name: "Toggle thread details panel" })).toBeVisible();
  expect(toggle.closest("[inert]")).toBeNull();
});

describe("native sidebar persistence defaults", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("keeps the closing sidebar inert and returns it to the mobile drawer", () => {
    localStorage.setItem("nap.sidebar.collapsed", "true");
    render(
      <Dashboard sidebar={<nav aria-label="Sessions">Sessions</nav>} hero={<p>Composer</p>} />,
    );
    const sidebar = screen.getByRole("navigation", { name: "Sessions" });
    expect(sidebar.closest("[inert]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open sessions" }));
    expect(sidebar.closest("[inert]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close sessions" }));
    expect(sidebar.closest("[inert]")).not.toBeNull();

    const toggle = screen.getByRole("button", { name: "Expand sidebar" });
    fireEvent.click(toggle);
    expect(sidebar.closest("[inert]")).toBeNull();
    fireEvent.click(toggle);
    expect(sidebar.closest("[inert]")).not.toBeNull();
    expect(toggle).toHaveFocus();
  });

  it("resizes by how far the handle is dragged, so a grab mid-reopen keeps the saved width", () => {
    localStorage.setItem("nap.sidebar.width", "320");
    render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
    const handle = screen.getByRole("separator", { name: "Sidebar width" });
    handle.setPointerCapture = () => {};

    // While the column is still widening, the handle sits at x=142, not at the saved 320.
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 142 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 146 });
    expect(handle).toHaveAttribute("aria-valuenow", "324");
    expect(localStorage.getItem("nap.sidebar.width")).toBe("324");
  });

  it("gives back the chosen width after the window narrows to a phone and widens again", () => {
    const desktop = window.innerWidth;
    const setWindowWidth = (to: number) =>
      act(() => {
        window.innerWidth = to;
        window.dispatchEvent(new Event("resize"));
      });
    try {
      window.innerWidth = 1440;
      localStorage.setItem("nap.sidebar.width", "320");
      render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
      const handle = screen.getByRole("separator", { name: "Sidebar width" });
      expect(handle).toHaveAttribute("aria-valuenow", "320");

      setWindowWidth(390);
      expect(handle).toHaveAttribute("aria-valuenow", "208");
      expect(localStorage.getItem("nap.sidebar.width")).toBe("320");

      setWindowWidth(1440);
      expect(handle).toHaveAttribute("aria-valuenow", "320");
      expect(localStorage.getItem("nap.sidebar.width")).toBe("320");
    } finally {
      window.innerWidth = desktop;
    }
  });

  it("keeps the chosen width when the page opens in a phone-width window", () => {
    const desktop = window.innerWidth;
    try {
      window.innerWidth = 390;
      localStorage.setItem("nap.sidebar.width", "320");
      render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
      const handle = screen.getByRole("separator", { name: "Sidebar width" });
      expect(handle).toHaveAttribute("aria-valuenow", "208");
      expect(localStorage.getItem("nap.sidebar.width")).toBe("320");

      act(() => {
        window.innerWidth = 1440;
        window.dispatchEvent(new Event("resize"));
      });
      expect(handle).toHaveAttribute("aria-valuenow", "320");
    } finally {
      window.innerWidth = desktop;
    }
  });

  it("restores and updates the real app's existing width and collapse keys", () => {
    localStorage.setItem("nap.sidebar.width", "320");
    localStorage.setItem("nap.sidebar.collapsed", "true");
    const view = render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    const handle = screen.getByRole("separator", { name: "Sidebar width" });
    expect(handle).toHaveAttribute("aria-valuenow", "320");
    expect(localStorage.getItem("nap.sidebar.collapsed")).toBe("false");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(localStorage.getItem("nap.sidebar.width")).toBe("304");
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(localStorage.getItem("nap.sidebar.collapsed")).toBe("true");

    view.unmount();
    render(<Dashboard sidebar={<p>Sessions</p>} hero={<p>Composer</p>} />);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(screen.getByRole("separator", { name: "Sidebar width" })).toHaveAttribute(
      "aria-valuenow",
      "304",
    );
  });
});
