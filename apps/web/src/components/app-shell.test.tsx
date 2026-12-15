import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handOffStartedPrompt } from "../chat/started-prompt.ts";
import { BACKOFF } from "../hooks/use-event-stream.ts";
import { CommandPalette } from "../palette/command-palette.tsx";
import { CommandRegistryContext, createCommandRegistry } from "../palette/registry.ts";
import { ev, PROJECT_ID, SESSION_ID } from "../testing/events.ts";
import { sockets } from "../testing/fake-socket.ts";
import { JOB_ID, jobLog } from "../testing/job-events.ts";
import { mediaBrowser } from "../testing/media-browser.ts";
import { modelList } from "../testing/model-list.ts";
import { savePanelOpen } from "../testing/open-panel.ts";
import { AppShell } from "./app-shell.tsx";

/**
 * Queries go through roles and accessible names, never class names or test ids.
 *
 * That matters more here than usual now that the panes have no visible headings: the workbench
 * says which half is showing with a tab, and the chat's own name exists only for a reader. A
 * region nobody can name is a region a screen reader cannot find, and with the title bars gone
 * these assertions are the only thing keeping those names alive.
 */

/**
 * The shell asks the server which project it is showing, and subscribes to its log. Both come in
 * as arguments, so this file supplies a server that answers and a socket that opens — rather
 * than stubbing the global `fetch` with a promise that never settles, which pinned every
 * assertion here to the first frame.
 */
const fetchJson = async (url: string): Promise<Response> => {
  const body = url.includes("/files")
    ? { files: ["src/App.tsx"], ready: true }
    : {
        projectId: PROJECT_ID,
        // `ready`, not `running`: the record's own vocabulary, and the schema refuses anything
        // else — a record that fails to parse leaves the whole shell in its error state, which
        // is a workspace none of the assertions below meant to be describing.
        name: "Todo app",
        status: "ready",
        sandboxId: "sbx_1",
        updatedAt: "2026-08-09T12:30:00.000Z",
        sessionIds: [SESSION_ID],
      };

  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

/** The shell under test, wired to a server that answers and a socket that can be pushed to. */
function shell() {
  return (
    <AppShell projectId={PROJECT_ID} fetchJson={fetchJson} createSocket={sockets().createSocket} />
  );
}

describe("AppShell", () => {
  beforeEach(() => {
    localStorage.clear();
    savePanelOpen(PROJECT_ID);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("opens the recording viewer empty state from thread details", async () => {
    render(shell());
    await screen.findByRole("button", { name: /Rename this project.*Todo app/ });
    fireEvent.click(screen.getByRole("button", { name: "Toggle thread details panel" }));
    fireEvent.click(screen.getByRole("button", { name: "Test recordings" }));
    const dialog = await screen.findByRole("dialog", { name: "Test recording viewer" });
    expect(
      within(dialog).getByText("No browser test recordings in this session yet"),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close test recording viewer" }));
    expect(screen.queryByRole("dialog", { name: "Test recording viewer" })).not.toBeInTheDocument();
  });

  it("opens the Computer tab when a pop-out URL is loaded", async () => {
    const previous = window.location.href;
    window.history.replaceState(null, "", "?panel=computer");
    try {
      render(shell());
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "Computer" })).toHaveAttribute(
          "aria-selected",
          "true",
        ),
      );
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("opens an owner recording from the existing log and unmounts the viewer on close", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const net = sockets();
    render(
      <AppShell projectId={PROJECT_ID} fetchJson={fetchJson} createSocket={net.createSocket} />,
    );
    await waitFor(() => expect(net.opened).toHaveLength(1));
    await act(async () => {
      net.latest.open();
      net.latest.deliver({
        type: "event",
        event: ev(
          "test.started",
          { jobId: JOB_ID, commitSha: "abcdef1", objective: "Save a note" },
          1,
        ),
      });
      net.latest.deliver({
        type: "event",
        event: ev(
          "test.recording",
          {
            recording: {
              state: "available",
              key: "private-key",
              durationMs: 1000,
              width: 1024,
              height: 768,
              interrupted: false,
            },
          },
          2,
        ),
      });
      net.latest.deliver({
        type: "event",
        event: ev(
          "test.completed",
          { jobId: JOB_ID, status: "completed", counts: { passed: 1, failed: 0, untested: 0 } },
          3,
        ),
      });
      net.latest.deliver({ type: "ready" });
    });
    const watch = screen.getByRole("button", { name: "Watch recording, 0:01" });
    // The card's thumbnail is the recording's own first frame, from the address the viewer plays.
    expect(watch.querySelector("video")).toHaveAttribute(
      "src",
      expect.stringContaining(
        `/sessions/${SESSION_ID}/tests/7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/recording`,
      ),
    );
    fireEvent.click(watch);
    const dialog = await screen.findByRole("dialog", { name: "Test recording viewer" });
    expect(within(dialog).getByLabelText("Test recording")).toHaveAttribute(
      "src",
      expect.stringContaining(
        `/sessions/${SESSION_ID}/tests/7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/recording`,
      ),
    );
    expect(within(dialog).getByRole("link", { name: "Download recording" })).toHaveAttribute(
      "href",
      expect.stringContaining("/recording?download=1"),
    );
    expect(net.opened).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close test recording viewer" }));
    expect(screen.queryByRole("dialog", { name: "Test recording viewer" })).not.toBeInTheDocument();
  });

  it("tells the session lists to read again when a turn starts or ends, or the session is named, after the replay", async () => {
    const announced = vi.spyOn(BroadcastChannel.prototype, "postMessage");
    const changes = () => announced.mock.calls.filter(([message]) => message === "changed").length;
    const net = sockets();
    render(
      <AppShell projectId={PROJECT_ID} fetchJson={fetchJson} createSocket={net.createSocket} />,
    );
    await waitFor(() => expect(net.opened).toHaveLength(1));
    const renamed = (seq: number) =>
      ev(
        "project.renamed",
        {
          name: "Standup streak tracker",
          source: "model",
          model: "openai/gpt-5.6-luna",
          usage: { inputTokens: 900, outputTokens: 6 },
        },
        seq,
      );
    await act(async () => {
      net.latest.open();
      // History: every list already read what it says when it loaded.
      net.latest.deliver({ type: "event", event: renamed(1) });
      net.latest.deliver({
        type: "event",
        event: ev(
          "turn.completed",
          { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 5, commitSha: null },
          2,
        ),
      });
      net.latest.deliver({ type: "ready" });
    });
    expect(changes()).toBe(0);

    await act(async () =>
      net.latest.deliver({ type: "event", event: ev("turn.started", { source: "user" }, 3) }),
    );
    await waitFor(() => expect(changes()).toBe(1));
    await act(async () =>
      net.latest.deliver({
        type: "event",
        event: ev(
          "turn.completed",
          { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 5, commitSha: null },
          4,
        ),
      }),
    );
    await waitFor(() => expect(changes()).toBe(2));
    await act(async () => net.latest.deliver({ type: "event", event: renamed(5) }));
    await waitFor(() => expect(changes()).toBe(3));
  });

  it("opens thread details through the header, waits for replay, and refreshes after preview readiness", async () => {
    const net = sockets();
    let ready = false;
    const request = vi.fn(async (url: string) => {
      if (url.endsWith("/github"))
        return Response.json({
          repository: null,
          jobs: [],
          feedback: [],
          followUpPolicy: "owner_approval",
        });
      if (url.includes("/changes?"))
        return ready
          ? Response.json({
              ready: true,
              scope: "branch",
              base: "a",
              head: "b",
              baseLabel: "main",
              branch: "nap/restored",
              revision: "restored",
              capturedAt: "2026-10-24T10:00:00.000Z",
              truncated: false,
              files: [],
            })
          : Response.json({ error: "Start a task to create the workspace." }, { status: 409 });
      return fetchJson(url);
    });
    const view = render(
      <AppShell projectId={PROJECT_ID} fetchJson={request} createSocket={net.createSocket} />,
    );
    try {
      await waitFor(() => expect(net.opened).toHaveLength(1));
      const toggle = screen.getByRole("button", { name: "Toggle thread details panel" });
      fireEvent.click(toggle);
      expect(screen.getByRole("dialog", { name: "Thread details" })).toHaveFocus();
      expect(request.mock.calls.filter(([url]) => url.includes("/changes?"))).toHaveLength(0);
      await act(async () => {
        net.latest.open();
        net.latest.deliver({ type: "ready" });
      });
      await waitFor(() =>
        expect(request.mock.calls.filter(([url]) => url.includes("/changes?"))).toHaveLength(1),
      );
      expect(screen.getByRole("button", { name: "Changes, not counted yet" })).toBeVisible();
      ready = true;
      await act(async () =>
        net.latest.deliver({
          type: "event",
          event: ev("preview.ready", { url: "https://preview.test", port: 5173 }, 1),
        }),
      );
      expect(await screen.findByRole("button", { name: "Branch nap/restored" })).toBeVisible();
      expect(request.mock.calls.filter(([url]) => url.includes("/changes?"))).toHaveLength(2);
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Thread details" }), { key: "Escape" });
      expect(toggle).toHaveFocus();
    } finally {
      view.unmount();
    }
  });

  it.each(["ordinary-event", "socket-reconnect"])(
    "keeps the existing preview iframe across %s",
    async (scenario) => {
      vi.useFakeTimers();
      const net = sockets();
      const view = render(
        <AppShell projectId={PROJECT_ID} fetchJson={fetchJson} createSocket={net.createSocket} />,
      );
      try {
        await act(async () => {});
        expect(net.opened).toHaveLength(1);
        await act(async () => {
          net.latest.open();
          net.latest.deliver({
            type: "event",
            event: ev("preview.ready", { url: "https://5173-existing.e2b.dev", port: 5173 }, 1),
          });
        });
        expect(screen.queryByTitle("App preview")).toBeNull();
        await act(async () => net.latest.deliver({ type: "ready" }));
        const original = screen.getByTitle("App preview");
        expect(original.isConnected).toBe(true);

        if (scenario === "ordinary-event") {
          await act(async () => {
            net.latest.deliver({
              type: "event",
              event: ev("agent.message", { text: "Still here" }, 2),
            });
          });
        } else {
          act(() => net.latest.drop());
          expect(screen.getByTitle("App preview")).toBe(original);
          await act(async () => {
            await vi.advanceTimersByTimeAsync(BACKOFF.initialMs);
          });
          expect(net.opened).toHaveLength(2);
          expect(net.seqOf(1)).toBe("1");
          expect(new URL(net.latest.url).searchParams.get("repairOwnership")).toBe("1");
          expect(original.isConnected).toBe(true);
          expect(screen.getByTitle("App preview")).toBe(original);
          await act(async () => net.latest.open());
          expect(original.isConnected).toBe(true);
          expect(screen.getByTitle("App preview")).toBe(original);
          await act(async () => net.latest.deliver({ type: "ready" }));
        }
        expect(original.isConnected).toBe(true);
        expect(screen.getByTitle("App preview")).toBe(original);
      } finally {
        view.unmount();
      }
    },
  );

  it("keeps a mobile draft, reference and chosen model while inspecting code", async () => {
    // A phone with nothing saved: the panel starts closed, over nothing.
    localStorage.clear();
    const media = mediaBrowser();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 980px)",
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    const models = modelList();
    const net = sockets();
    const view = render(
      <AppShell
        projectId={PROJECT_ID}
        createSocket={net.createSocket}
        fetchJson={(url) =>
          url.endsWith("/models") ? Promise.resolve(Response.json(models)) : fetchJson(url)
        }
      />,
    );
    try {
      // The session first: until the record names it, the panel layout is keyed "pending", and
      // its arrival restores the narrow layout from scratch.
      await waitFor(() => expect(net.opened).toHaveLength(1));
      await screen.findByRole("button", { name: "Model" });
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
        target: { value: "Keep this draft" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
      fireEvent.click(screen.getByRole("button", { name: /Opus/ }));
      // A line picked keeps the popup open for its effort; the level closes it.
      fireEvent.click(screen.getByRole("radio", { name: "High" }));
      fireEvent.change(screen.getByLabelText("Attach images or videos"), {
        target: { files: [new File(["small"], "reference.png", { type: "image/png" })] },
      });
      await screen.findByRole("button", { name: "Remove reference.png" });
      const preview = screen.getByRole("img", { name: "reference.png" }).getAttribute("src");

      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      expect(screen.getByRole("button", { name: /Opus, Anthropic, in use/ })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show right panel" }));
      fireEvent.click(screen.getByRole("tab", { name: "Files" }));
      expect(screen.queryByRole("region", { name: "Chat" })).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Opus, Anthropic/ })).toBeNull();
      expect(media.revokeObjectURL).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Close right panel" }));

      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Keep this draft");
      expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus");
      expect(screen.getByRole("img", { name: "reference.png" })).toHaveAttribute(
        "src",
        preview ?? "",
      );
      expect(net.opened).toHaveLength(1);
    } finally {
      view.unmount();
      media.restore();
    }
  });

  it("keeps Stop available after a mobile tab switch before the worker's first event", async () => {
    // A phone with nothing saved: the panel starts closed, over nothing.
    localStorage.clear();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    const net = sockets();
    render(
      <AppShell
        projectId={PROJECT_ID}
        createSocket={net.createSocket}
        fetchJson={(url) =>
          url.endsWith("/turns")
            ? Promise.resolve(
                Response.json(
                  { accepted: true, requestId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" },
                  { status: 202 },
                ),
              )
            : fetchJson(url)
        }
      />,
    );
    await waitFor(() => expect(net.opened).toHaveLength(1));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Build this" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Stop" });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Show right panel" }));
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    fireEvent.click(screen.getByRole("button", { name: "Close right panel" }));
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    // Still known to be running, with the prompt not yet in the log: nothing more is taken until
    // it lands, since the composer tracks one submission at a time.
    expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
  });

  // The feedback follow-up is a turn the GitHub panel starts, and it should run on what a message
  // typed into the composer would: the same line and effort, dropped and defaulted the same way.
  const STARTED = "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f";
  it.each([
    {
      case: "a line and effort picked",
      key: "openrouter",
      pick: true,
      expected: { model: "opus", effort: "high" },
    },
    { case: "nothing picked", key: "openrouter", pick: false, expected: {} },
    // Sol handed over from the dashboard, then an Anthropic key: the line is dropped, as a typed
    // message drops it, and the effort still goes.
    {
      case: "a line this caller cannot run",
      key: "anthropic",
      handOver: "sol",
      pick: false,
      expected: { effort: "high" },
    },
  ] as const)("asks for feedback on what a typed message would use: $case", async (scenario) => {
    localStorage.setItem(
      `nap.right-panel.v1:guest:${PROJECT_ID}:pending`,
      JSON.stringify({ version: 1, tabs: [{ kind: "pr" }], active: "pr", open: true }),
    );
    if ("handOver" in scenario)
      handOffStartedPrompt({
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        requestId: STARTED,
        text: "Started from the dashboard",
        model: scenario.handOver,
        effort: "high",
      });
    const models = modelList({ key: scenario.key });
    const posted: Record<string, unknown> = {};
    const request = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/models")) return Response.json(models);
      if (url.endsWith("/github"))
        return Response.json({
          repository: {
            projectId: PROJECT_ID,
            sessionId: SESSION_ID,
            userId: PROJECT_ID,
            installationId: 42,
            repository: {
              id: 101,
              fullName: "nap-team/site",
              defaultBranch: "main",
              private: true,
            },
            baseBranch: "main",
            environment: { setupCommand: null, devCommand: null, previewPort: null },
            autoPublish: true,
          },
          jobs: [],
          feedback: [
            {
              id: "delivery-1",
              projectId: PROJECT_ID,
              jobId: PROJECT_ID,
              kind: "checks",
              summary: "CI failed on the pull request.",
              requestId: null,
              createdAt: "2026-10-19T10:00:00.000Z",
            },
          ],
          followUpPolicy: "owner_approval",
        });
      if (init?.method === "POST") {
        posted[url.includes("/github/feedback/") ? "feedback" : "turn"] = JSON.parse(
          String(init.body),
        );
        return url.includes("/github/feedback/")
          ? Response.json({ requestId: "f7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" }, { status: 202 })
          : Response.json(
              { accepted: true, requestId: "a7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" },
              { status: 202 },
            );
      }
      return fetchJson(url);
    };
    const net = sockets();
    const view = render(
      <AppShell projectId={PROJECT_ID} fetchJson={request} createSocket={net.createSocket} />,
    );
    try {
      await waitFor(() => expect(net.opened).toHaveLength(1));
      await act(async () => {
        net.latest.open();
        // The handed-over prompt has run and failed, so the composer is free to type into.
        if ("handOver" in scenario)
          for (const event of [
            ev("user.message", { text: "Started from the dashboard" }, 1, { turnId: STARTED }),
            ev("turn.started", { source: "user" }, 2, { turnId: STARTED }),
            ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 3, {
              turnId: STARTED,
            }),
          ])
            net.latest.deliver({ type: "event", event });
        net.latest.deliver({ type: "ready" });
      });
      await screen.findByRole("button", { name: /^Model/ });
      if (scenario.pick) {
        fireEvent.click(screen.getByRole("button", { name: /^Model/ }));
        fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
        fireEvent.click(screen.getByRole("button", { name: /Opus/ }));
        fireEvent.click(screen.getByRole("radio", { name: "High" }));
      }
      fireEvent.click(await screen.findByRole("button", { name: "Ask nap to address feedback" }));
      await waitFor(() => expect(posted.feedback).toBeDefined());
      expect(posted.feedback).toEqual(scenario.expected);

      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
        target: { value: "A typed message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(posted.turn).toBeDefined());
      const { model, effort } = posted.turn as { model?: string; effort?: string };
      expect(JSON.parse(JSON.stringify({ model, effort }))).toEqual(posted.feedback);
    } finally {
      view.unmount();
      localStorage.clear();
    }
  });

  it("draws no line or card for what happened while the chat was out of view", async () => {
    const net = sockets();
    render(
      <AppShell projectId={PROJECT_ID} createSocket={net.createSocket} fetchJson={fetchJson} />,
    );
    await waitFor(() => expect(net.opened).toHaveLength(1));
    await act(async () => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: ev("user.message", { text: "First" }, 1) });
      net.latest.deliver({ type: "ready" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Hide chat" }));
    await act(async () => {
      net.latest.deliver({
        type: "event",
        event: ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 2),
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Show chat" }));

    expect((await screen.findAllByText("The workspace couldn't start.")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/new since you were last here/i)).toBeNull();
    expect(screen.queryByRole("region", { name: /while you were away/i })).toBeNull();
    expect(localStorage.getItem(`nap.seen.${SESSION_ID}`)).toBeNull();
  });

  it("opens a file the agent mentions in the Code tab", async () => {
    const net = sockets();
    render(
      <AppShell projectId={PROJECT_ID} createSocket={net.createSocket} fetchJson={fetchJson} />,
    );
    await waitFor(() => expect(net.opened).toHaveLength(1));
    await act(async () => {
      net.latest.open();
      net.latest.deliver({
        type: "event",
        event: ev("agent.message", { text: "The list is in `src/App.tsx`." }, 1),
      });
      net.latest.deliver({ type: "ready" });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Open src/App.tsx" }));

    expect(screen.getByRole("tab", { name: "App.tsx" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "src/App.tsx (read-only)" })).toBeInTheDocument();
  });

  it("offers the palette Files, Browser and the changed files, each opening its tab", async () => {
    // jsdom has `<dialog>` without its methods; these toggle `open` as the real ones do.
    HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
    const registry = createCommandRegistry();
    render(
      <CommandRegistryContext.Provider value={registry}>
        <CommandPalette registry={registry} />
        {shell()}
      </CommandRegistryContext.Provider>,
    );
    const pick = (name: string) => {
      fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true });
      fireEvent.click(screen.getByRole("option", { name }));
    };
    expect(registry.list().map((command) => command.label)).toEqual([
      "Open Files",
      "Open Browser",
      "Show changed files",
    ]);
    pick("Open Files");
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
    pick("Show changed files");
    expect(screen.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
    pick("Open Browser");
    expect(screen.getByRole("tab", { name: "Browser" })).toHaveAttribute("aria-selected", "true");
  });

  it("mounts the chat beside the workbench", () => {
    render(shell());

    expect(screen.getByRole("region", { name: "Chat" })).toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Browser" })).toBeInTheDocument();
  });

  it("offers both halves of the workbench, with the preview showing first", () => {
    // The preview is what somebody came to watch; the code is what they go looking for.
    render(shell());

    expect(screen.getByRole("tab", { name: "Browser" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "false");
  });

  it("shows the code when its tab is pressed", () => {
    render(shell());

    fireEvent.click(screen.getByRole("tab", { name: "Files" }));

    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "Files" })).toBeVisible();
  });

  it("gives the whole window to the workbench when the chat is hidden", () => {
    render(shell());

    fireEvent.click(screen.getByRole("button", { name: /hide chat/i }));

    expect(screen.queryByRole("region", { name: "Chat" })).toBeNull();
    expect(screen.getByRole("button", { name: /show chat/i })).toBeInTheDocument();
  });

  it("keeps where the job stands on screen once the chat is hidden", async () => {
    // Anything inside the chat pane goes with it, so the job's phase lives in the bar: otherwise
    // collapsing the chat would take the one signal saying whether the project works off the
    // screen — precisely when the preview is most dominant.
    const net = sockets();
    const log = jobLog();
    render(
      <AppShell projectId={PROJECT_ID} fetchJson={fetchJson} createSocket={net.createSocket} />,
    );

    await waitFor(() => expect(net.opened).toHaveLength(1));
    await act(async () => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: log.opened() });
      net.latest.deliver({
        type: "event",
        event: log.at("verification.started", { jobId: JOB_ID }),
      });
      net.latest.deliver({ type: "ready" });
    });

    const bar = () => screen.getByRole("status", { name: /job phase/i });
    expect(bar()).toHaveTextContent(/verifying/i);

    fireEvent.click(screen.getByRole("button", { name: /hide chat/i }));

    expect(screen.queryByRole("region", { name: "Chat" })).toBeNull();
    expect(bar()).toHaveTextContent(/verifying/i);
  });

  it("lets the divider be moved without a mouse", () => {
    // A drag handle that only answers a pointer is unreachable for anybody who does not use
    // one, and this one decides how much of the screen the transcript gets.
    render(shell());

    const divider = screen.getByRole("separator", { name: /right panel width/i });
    const before = Number(divider.getAttribute("aria-valuenow"));

    fireEvent.keyDown(divider, { key: "ArrowRight" });

    expect(Number(divider.getAttribute("aria-valuenow"))).toBeLessThan(before);
  });

  it("renders exactly one main landmark", () => {
    render(shell());

    expect(screen.getAllByRole("main")).toHaveLength(1);
  });

  it("clips at the frame, so no pane can scroll the whole page", () => {
    /*
     * Reached by class, which this file otherwise never does, and it is worth saying why rather
     * than quietly making an exception. The workspace is a fixed-height frame: only the iframe,
     * the file viewer, the tree and the transcript may scroll. Nothing clipped between `main` and
     * the document, and `html, body` are `height: 100%` with overflow visible — so one leaking
     * row in the transcript scrolled the entire page, top bar and all, out of the window.
     *
     * jsdom lays nothing out. `scrollHeight` is 0 for every element here, so the declaration is
     * the only observable and this test cannot prove the page does not scroll — only that the
     * clamp has not been dropped by a refactor. The measurement that proves it needs a browser:
     * `documentElement.scrollHeight === documentElement.clientHeight`.
     */
    const { container } = render(shell());

    expect(screen.getByRole("main")).toHaveClass("overflow-hidden");
    expect(container.firstElementChild).toHaveClass("overflow-hidden");
  });

  it("keeps the workbench controls in the workspace banner", () => {
    render(shell());
    expect(screen.getByRole("banner")).not.toContainElement(
      screen.getByRole("tablist", { name: "Workbench" }),
    );
    expect(screen.getByRole("tablist", { name: "Workbench" })).toBeInTheDocument();
  });
});
