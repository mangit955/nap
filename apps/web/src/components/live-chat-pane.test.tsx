/**
 * That the retry button is actually connected to something.
 *
 * Every other test in this folder renders the presentational half with a `vi.fn()`, which proves
 * the button calls its prop and says nothing about whether the live component passes one. That
 * gap is not theoretical: dropping the `onRetry` line from `LiveChatPane` left all 232 web tests
 * green while the button silently stopped existing — the same class of bug as the boot wiring
 * that once shipped a server with its rate limits unwired, and found the same way — by deleting
 * the line to see what failed.
 *
 * Nothing is mocked. The pane takes its log and its `fetchJson` as arguments, so the real
 * submission hook runs against a fake server and the real fold turns the fake server's events
 * into the transcript the button is drawn from.
 */

import { InMemoryEventBus } from "@nap/db/testing/in-memory-event-bus";
import { InMemoryEventStore } from "@nap/db/testing/in-memory-event-store";
import type { MediaAttachment } from "@nap/shared/media";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, StrictMode, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../api/src/app.ts";
import { createLogger } from "../../../api/src/logger.ts";
import { type ModelPolicy, resolveTurnAccess } from "../../../api/src/turns/model-access.ts";
import { stashFirstPrompt } from "../chat/first-prompt.ts";
import { jobView } from "../chat/job-summary.ts";
import { handOffStartedPrompt, peekStartedPrompt } from "../chat/started-prompt.ts";
import type { SessionLog } from "../hooks/use-session-log.ts";
import { ev, OTHER_SESSION_ID, PROJECT_ID, SESSION_ID } from "../testing/events.ts";
import { JOB_ID, jobLog } from "../testing/job-events.ts";
import { mediaBrowser } from "../testing/media-browser.ts";
import { modelList } from "../testing/model-list.ts";
import { LiveChatPane } from "./chat-pane.tsx";

const MODELS = modelList();

const FIRST_PROMPT = {
  text: "Use the pasted layout and this flow",
  model: "opus",
  attachments: [
    {
      kind: "image",
      name: "pasted.png",
      frames: [{ mediaType: "image/jpeg", data: "/9j/DDDD", timestamp: 0 }],
    },
    {
      kind: "video",
      name: "flow.webm",
      duration: 4,
      frames: [
        { mediaType: "image/jpeg", data: "/9j/AAAA", timestamp: 0.2 },
        { mediaType: "image/jpeg", data: "/9j/BBBB", timestamp: 2 },
        { mediaType: "image/jpeg", data: "/9j/CCCC", timestamp: 3.8 },
      ],
    },
  ] satisfies MediaAttachment[],
};

/** Every turn the pane asked for, so "the retry went through `submit`" is a countable thing. */
let turns: { message: string; model?: string; plan?: unknown; fixesTest?: string }[] = [];

/** A server that answers the three requests this pane makes on mount, and accepts a turn. */
const fetchJson = async (url: string, init?: RequestInit): Promise<Response> => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  if (url.endsWith("/models")) return json(MODELS);
  if (url.includes("/account/api-key")) return json({ present: false });
  if (url.includes("/turns")) {
    if (init?.method !== "POST") return json({ id: url.split("/").at(-1), state: "queued" });
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      message: string;
      model?: string;
      plan?: unknown;
    };
    turns.push(body);
    return json({ accepted: true, requestId: "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" }, 202);
  }

  return json({ files: [], ready: true });
};

/** A log holding one failed turn — which is what puts a retry button on screen. */
function failedTurn(): SessionLog {
  const events = [
    ev("user.message", { text: "build me a todo list" }, 1),
    ev("turn.started", { source: "user" }, 2),
    ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 3),
  ];

  return {
    events,
    status: "open",
    lastSeq: 3,
    replayed: true,
    preview: { status: "idle" },
    changed: new Set(),
    jobs: jobView(events),
  };
}

beforeEach(() => {
  turns = [];
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("LiveChatPane in plan mode", () => {
  const PLAN_TURN = "00000000-0000-4000-8000-0000000000aa";
  const NEXT_TURN = "00000000-0000-4000-8000-0000000000bb";
  const LATE_TURN = "00000000-0000-4000-8000-0000000000cc";

  /** A log whose last turn proposed a plan and ended waiting on it. */
  function awaitingPlan(): SessionLog {
    const events = [
      ev("user.message", { text: "add a dark theme", plan: { intent: "propose" } }, 1, {
        turnId: PLAN_TURN,
      }),
      ev("turn.started", { source: "user" }, 2, { turnId: PLAN_TURN }),
      ev("plan.proposed", { toolCallId: "plan", title: "Dark theme", plan: "1. Tokens" }, 3, {
        turnId: PLAN_TURN,
      }),
      ev(
        "turn.completed",
        {
          usage: { inputTokens: 1, outputTokens: 1 },
          durationMs: 1,
          commitSha: null,
          awaiting: "plan_approval",
        },
        4,
        { turnId: PLAN_TURN },
      ),
    ];
    return { ...failedTurn(), events, lastSeq: 4, jobs: jobView(events) };
  }

  it("sends an approval that names the plan's turn", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={awaitingPlan()} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.plan).toEqual({ intent: "approve", planTurnId: PLAN_TURN });
  });

  it("sends requested changes as another request for a plan", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={awaitingPlan()} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), {
      target: { value: "keep light as default" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send changes" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatchObject({
      message: "keep light as default",
      plan: { intent: "propose" },
    });
  });

  it("sends a message typed with plan mode on as a request for a plan", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={failedTurn()} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: "Plan mode" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "add search" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatchObject({ message: "add search", plan: { intent: "propose" } });
  });

  /** A log whose last turn asked a question and ended, in plan mode or not. */
  function asked(plan: boolean): SessionLog {
    const events = [
      ev(
        "user.message",
        { text: "add auth", ...(plan ? { plan: { intent: "propose" } } : {}) },
        1,
        {
          turnId: PLAN_TURN,
        },
      ),
      ev("turn.started", { source: "user" }, 2, { turnId: PLAN_TURN }),
      ev(
        "agent.question",
        {
          toolCallId: "q1",
          question: "Which provider?",
          options: [
            { label: "Email", description: null },
            { label: "GitHub", description: null },
          ],
          multiSelect: false,
        },
        3,
        { turnId: PLAN_TURN },
      ),
      ev(
        "turn.completed",
        { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, commitSha: null },
        4,
        { turnId: PLAN_TURN },
      ),
    ];
    return { ...failedTurn(), events, lastSeq: 4, jobs: jobView(events) };
  }

  it("answers a question a plan mode turn asked as another plan mode turn, never as a build", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={asked(true)} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatchObject({ message: "GitHub", plan: { intent: "propose" } });
  });

  it("answers an ordinary question as an ordinary turn", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={asked(false)} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: /GitHub/ }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.message).toBe("GitHub");
    expect(turns[0]?.plan).toBeUndefined();
  });

  it("offers the plan again when the turn approving it failed, and its retry approves it", async () => {
    const base = awaitingPlan();
    const events = [
      ...base.events,
      ev(
        "user.message",
        { text: "Approved. Build this plan.", plan: { intent: "approve", planTurnId: PLAN_TURN } },
        5,
        { turnId: NEXT_TURN },
      ),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 6, {
        turnId: NEXT_TURN,
      }),
    ];
    const log = { ...base, events, lastSeq: 6, jobs: jobView(events) };
    render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={fetchJson} />);
    expect(await screen.findByRole("button", { name: "Approve plan" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.plan).toEqual({ intent: "approve", planTurnId: PLAN_TURN });
  });

  it("offers no retry of an approval whose plan is no longer waiting, which could only be refused", async () => {
    const base = awaitingPlan();
    const events = [
      ...base.events,
      ev("user.message", { text: "something else" }, 5, { turnId: NEXT_TURN }),
      ev(
        "turn.completed",
        { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, commitSha: null },
        6,
        { turnId: NEXT_TURN },
      ),
      ev(
        "user.message",
        { text: "Approved. Build this plan.", plan: { intent: "approve", planTurnId: PLAN_TURN } },
        7,
        { turnId: LATE_TURN },
      ),
      ev("turn.failed", { reason: "internal", message: "That plan was no longer waiting." }, 8, {
        turnId: LATE_TURN,
      }),
    ];
    const log = { ...base, events, lastSeq: 8, jobs: jobView(events) };
    render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={fetchJson} />);
    expect(await screen.findByText("That plan was no longer waiting.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve plan" })).toBeNull();
  });

  it("cannot approve twice while the first approval is still on its way", async () => {
    const hanging = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes("/turns") && init?.method === "POST") {
        turns.push(JSON.parse(String(init.body ?? "{}")));
        return new Promise<Response>(() => {});
      }
      return fetchJson(url, init);
    };
    render(<LiveChatPane sessionId={SESSION_ID} log={awaitingPlan()} fetchJson={hanging} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    const again = screen.getByRole("button", { name: "Approve plan" });
    expect(again).toBeDisabled();
    fireEvent.click(again);
    expect(turns).toHaveLength(1);
  });

  it("retries a failed plan mode turn as a plan mode turn, never as a build", async () => {
    const events = [
      ev("user.message", { text: "add search", plan: { intent: "propose" } }, 1),
      ev("turn.started", { source: "user" }, 2),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 3),
    ];
    const log = { ...failedTurn(), events, jobs: jobView(events) };
    render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={fetchJson} />);
    fireEvent.click(await screen.findByRole("button", { name: /try again/i }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]).toMatchObject({ message: "add search", plan: { intent: "propose" } });
  });
});

describe("LiveChatPane", () => {
  it("enables the composer and Context after reloading a recovered verification child", async () => {
    const request = "00000000-0000-4000-8000-000000000002";
    const repair = "00000000-0000-4000-8000-000000000003";
    const jobId = "00000000-0000-4000-8000-000000000004";
    const events = [
      ev("user.message", { text: "Build it" }, 1, { turnId: request }),
      ev("agent.message", { text: "Built the dashboard" }, 2, { turnId: request }),
      ev(
        "turn.completed",
        { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, commitSha: "abc" },
        3,
        { turnId: request },
      ),
      ev("user.message", { text: "Repair it", repair: { requestId: request, jobId } }, 4, {
        turnId: repair,
      }),
      ev("turn.started", { source: "verification" }, 5, { turnId: repair }),
      ev("turn.failed", { reason: "internal", message: "interrupted" }, 6, { turnId: repair }),
      ev("system.notice", { level: "warning", text: "Reopen the project" }, 7, { turnId: request }),
    ];
    const replayed = { ...failedTurn(), events, lastSeq: 7, jobs: jobView(events) };
    render(<LiveChatPane sessionId={SESSION_ID} log={replayed} fetchJson={fetchJson} />);
    await screen.findByRole("button", { name: "Model" });
    expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Agent is working" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Context, usage not reported"));
    expect(screen.getByRole("button", { name: "Compact context" })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Add a footer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.message).toBe("Add a footer");
  });

  it("enables the composer and Context after reloading a late duplicate recovery start", async () => {
    const compact = "00000000-0000-4000-8000-000000000002";
    const marker = ev("compaction.started", { id: compact, trigger: "manual" }, 4, {
      turnId: compact,
    });
    const events = [
      ev("user.message", { text: "old work" }, 1),
      ev("agent.message", { text: "Done" }, 2),
      ev(
        "turn.completed",
        {
          usage: { inputTokens: 1, outputTokens: 1 },
          durationMs: 10,
          commitSha: null,
        },
        3,
      ),
      marker,
      ev(
        "compaction.failed",
        {
          id: compact,
          message: "interrupted",
          cancelled: false,
          usage: null,
        },
        5,
        { turnId: compact },
      ),
      ev("turn.failed", { reason: "internal", message: "interrupted" }, 6, { turnId: compact }),
      { ...marker, seq: 7, createdAt: "2026-08-09T12:00:07.000Z" },
    ];
    const replayed = { ...failedTurn(), events, lastSeq: 7, jobs: jobView(events) };
    render(<LiveChatPane sessionId={SESSION_ID} log={replayed} fetchJson={fetchJson} />);
    await screen.findByRole("button", { name: "Model" });
    expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Agent is working" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Context, usage not reported"));
    expect(screen.getByRole("button", { name: "Compact context" })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Add a footer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.message).toBe("Add a footer");
  });

  it.each(["rate limit", "network"])(
    "restores the first dashboard prompt after a %s refusal and retries only on request",
    async (failure) => {
      stashFirstPrompt(PROJECT_ID, FIRST_PROMPT);
      const posted: unknown[] = [];
      const postFirst = async (url: string, init?: RequestInit) => {
        if (!url.endsWith("/turns")) return fetchJson(url, init);
        posted.push(JSON.parse(String(init?.body)));
        if (posted.length === 1) {
          if (failure === "network") throw new TypeError("Network unavailable");
          return Response.json({ error: "try again" }, { status: 429 });
        }
        return Response.json(
          { accepted: true, requestId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" },
          { status: 202 },
        );
      };
      const empty = { ...failedTurn(), events: [], lastSeq: 0, jobs: jobView([]) };
      const pane = (
        <StrictMode>
          <LiveChatPane
            projectId={PROJECT_ID}
            sessionId={SESSION_ID}
            log={empty}
            fetchJson={postFirst}
          />
        </StrictMode>
      );
      const view = render(pane);

      await screen.findByRole("alert");
      await waitFor(() => {
        expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(FIRST_PROMPT.text);
        expect(screen.getByRole("button", { name: "Remove pasted.png" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Remove flow.webm" })).toBeEnabled();
      });
      expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Opus");
      expect(screen.getByRole("img", { name: "flow.webm" })).toHaveAttribute(
        "src",
        "data:image/jpeg;base64,/9j/AAAA",
      );
      expect(view.container.querySelector("video")).toBeNull();
      view.rerender(pane);
      await act(async () => {});
      expect(posted).toEqual([
        {
          message: FIRST_PROMPT.text,
          model: FIRST_PROMPT.model,
          attachments: FIRST_PROMPT.attachments,
        },
      ]);

      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(posted).toHaveLength(2));
      expect(posted[1]).toEqual(posted[0]);
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      view.unmount();
      render(pane);
      await act(async () => {});
      expect(posted).toHaveLength(2);
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
      expect(screen.queryByRole("button", { name: "Remove flow.webm" })).not.toBeInTheDocument();
    },
  );

  it("lets a refused first dashboard prompt be edited and a reference removed before resend", async () => {
    stashFirstPrompt(PROJECT_ID, FIRST_PROMPT);
    const posted: unknown[] = [];
    const empty = { ...failedTurn(), events: [], lastSeq: 0, jobs: jobView([]) };
    render(
      <LiveChatPane
        projectId={PROJECT_ID}
        sessionId={SESSION_ID}
        log={empty}
        fetchJson={async (url, init) => {
          if (!url.endsWith("/turns")) return fetchJson(url, init);
          posted.push(JSON.parse(String(init?.body)));
          return posted.length < 3
            ? Response.json({ error: "permission required" }, { status: 403 })
            : Response.json(
                { accepted: true, requestId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" },
                { status: 202 },
              );
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(FIRST_PROMPT.text),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Use only the video flow" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove pasted.png" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({
      message: "Use only the video flow",
      model: FIRST_PROMPT.model,
      attachments: [FIRST_PROMPT.attachments[1]],
    });
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(
        "Use only the video flow",
      );
      expect(screen.getByRole("button", { name: "Remove flow.webm" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Remove pasted.png" })).not.toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(posted[2]).toEqual(posted[1]);
  });

  it("does not recover an accepted first prompt when a later transcript retry is refused", async () => {
    stashFirstPrompt(PROJECT_ID, FIRST_PROMPT);
    const posted: unknown[] = [];
    const empty = { ...failedTurn(), events: [], lastSeq: 0, jobs: jobView([]) };
    const postFirst = async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/turns")) return fetchJson(url, init);
      posted.push(JSON.parse(String(init?.body)));
      return posted.length === 1
        ? Response.json(
            { accepted: true, requestId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" },
            { status: 202 },
          )
        : Response.json({ error: "try again" }, { status: 429 });
    };
    const view = render(
      <LiveChatPane
        projectId={PROJECT_ID}
        sessionId={SESSION_ID}
        log={empty}
        fetchJson={postFirst}
      />,
    );
    await act(async () => {});
    const events = [
      ev("user.message", { text: FIRST_PROMPT.text, attachments: FIRST_PROMPT.attachments }, 1, {
        turnId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
      }),
      ev("turn.started", { source: "user" }, 2, { turnId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" }),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 3, {
        turnId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
      }),
      ev("user.message", { text: "A later unrelated prompt" }, 4),
      ev("turn.started", { source: "user" }, 5),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 6),
    ];
    view.rerender(
      <LiveChatPane
        projectId={PROJECT_ID}
        sessionId={SESSION_ID}
        log={{ ...empty, events, lastSeq: 6, jobs: jobView(events) }}
        fetchJson={postFirst}
      />,
    );
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled());
    fireEvent.click(screen.getAllByRole("button", { name: /try again/i })[1]!);
    await screen.findByRole("alert");
    await act(async () => {});
    expect(posted[1]).toEqual({ message: "A later unrelated prompt", model: FIRST_PROMPT.model });
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Remove pasted.png" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove flow.webm" })).not.toBeInTheDocument();
  });

  it("keeps the skeleton over a replay a dropped connection left half-delivered", () => {
    // The stream commits what it had when a socket drops mid-replay, so events can be here
    // before the log is: the pane waits for the rest rather than drawing the first part of it.
    const partial = failedTurn();
    render(
      <LiveChatPane
        sessionId={SESSION_ID}
        log={{ ...partial, events: partial.events.slice(0, 1), lastSeq: 1, replayed: false }}
        fetchJson={fetchJson}
      />,
    );

    expect(screen.getByRole("status", { name: /loading this conversation/i })).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Conversation" })).queryByText(
        "build me a todo list",
      ),
    ).toBeNull();
  });

  it("shows the front page's prompt at once, and only ever once", async () => {
    // The project's record and its log are each a round trip away, and the prompt that created
    // it is already in this tab. Waiting for both before showing it was a blank pane for the one
    // message the user just typed.
    stashFirstPrompt(PROJECT_ID, { text: "Build a habit tracker" });
    const REQUEST = "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f";
    const arriving: SessionLog = { ...failedTurn(), events: [], lastSeq: 0, replayed: false };
    const bubbles = () =>
      within(screen.getByRole("region", { name: "Conversation" })).queryAllByText(
        "Build a habit tracker",
      );
    const pane = (sessionId: string | undefined, log: SessionLog) => (
      <LiveChatPane projectId={PROJECT_ID} sessionId={sessionId} log={log} fetchJson={fetchJson} />
    );

    const view = render(pane(undefined, arriving));
    expect(bubbles()).toHaveLength(1);
    expect(screen.queryByRole("status", { name: /loading this conversation/i })).toBeNull();

    // The session arrives and the prompt is sent: the same bubble, not a second one.
    view.rerender(pane(SESSION_ID, arriving));
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(bubbles()).toHaveLength(1);

    // The log's own copy replaces it.
    const logged = [
      ev("user.message", { text: "Build a habit tracker" }, 1, { turnId: REQUEST }),
      ev("turn.started", { source: "user" }, 2, { turnId: REQUEST }),
    ];
    view.rerender(
      pane(SESSION_ID, {
        ...arriving,
        events: logged,
        lastSeq: 2,
        replayed: true,
        jobs: jobView(logged),
      }),
    );
    await act(async () => {});
    expect(bubbles()).toHaveLength(1);
    expect(turns).toHaveLength(1);
  });

  it("sends an accepted first dashboard media prompt once across effects and remounts", async () => {
    stashFirstPrompt(PROJECT_ID, FIRST_PROMPT);
    const posted: unknown[] = [];
    const empty = { ...failedTurn(), events: [], lastSeq: 0, jobs: jobView([]) };
    const pane = (
      <StrictMode>
        <LiveChatPane
          projectId={PROJECT_ID}
          sessionId={SESSION_ID}
          log={empty}
          fetchJson={async (url, init) => {
            if (url.endsWith("/turns")) posted.push(JSON.parse(String(init?.body)));
            return fetchJson(url, init);
          }}
        />
      </StrictMode>
    );
    const view = render(pane);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      message: FIRST_PROMPT.text,
      model: FIRST_PROMPT.model,
      attachments: FIRST_PROMPT.attachments,
    });
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Remove flow.webm" })).not.toBeInTheDocument();
    view.rerender(pane);
    view.unmount();
    render(pane);
    await act(async () => {});
    expect(posted).toHaveLength(1);
  });

  it("restores reference bytes after a refused POST and sends the same reference again", async () => {
    const browser = mediaBrowser();
    const posted: unknown[] = [];
    const postMedia = async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/turns")) return fetchJson(url, init);
      posted.push(JSON.parse(String(init?.body)));
      return posted.length === 1
        ? Response.json({ error: "try again" }, { status: 503 })
        : Response.json(
            { accepted: true, requestId: "8c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f" },
            { status: 202 },
          );
    };
    const empty = { ...failedTurn(), events: [], lastSeq: 0, jobs: jobView([]) };
    const view = render(<LiveChatPane sessionId={SESSION_ID} log={empty} fetchJson={postMedia} />);
    try {
      await screen.findByRole("button", { name: "Model" });
      fireEvent.change(screen.getByLabelText("Attach images or videos"), {
        target: { files: [new File(["small"], "reference.png", { type: "image/png" })] },
      });
      await screen.findByRole("button", { name: "Remove reference.png" });
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
        target: { value: "Use my layout" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await screen.findByRole("alert");
      await waitFor(() => {
        expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Use my layout");
        expect(screen.getByRole("button", { name: "Remove reference.png" })).toBeInTheDocument();
      });
      expect(browser.revokeObjectURL).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(posted).toHaveLength(2));
      expect(posted).toEqual(
        [0, 1].map(() => ({
          message: "Use my layout",
          attachments: [
            {
              kind: "image",
              name: "reference.png",
              frames: [{ mediaType: "image/jpeg", data: "/9j/AAAA", timestamp: 0 }],
            },
          ],
        })),
      );
      expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    } finally {
      view.unmount();
      browser.restore();
    }
  });

  it("retries replayed video references with every frame byte and timestamp intact", async () => {
    const attachments = [
      {
        kind: "video" as const,
        name: "flow.webm",
        duration: 4,
        frames: [
          { mediaType: "image/jpeg" as const, data: "/9j/AAAA", timestamp: 0.2 },
          { mediaType: "image/jpeg" as const, data: "/9j/BBBB", timestamp: 2 },
          { mediaType: "image/jpeg" as const, data: "/9j/CCCC", timestamp: 3.8 },
        ],
      },
    ];
    const events = [
      ev("user.message", { text: "Match this flow", attachments }, 51),
      ev("turn.started", { source: "user" }, 52),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 53),
    ];
    const replayed = { ...failedTurn(), events, lastSeq: 53, jobs: jobView(events) };
    const posted: unknown[] = [];
    render(
      <LiveChatPane
        sessionId={SESSION_ID}
        log={replayed}
        fetchJson={async (url, init) => {
          if (url.endsWith("/turns")) posted.push(JSON.parse(String(init?.body)));
          return fetchJson(url, init);
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await act(async () => {});
    expect(posted).toEqual([{ message: "Match this flow", attachments }]);
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("sends a failed turn's message again when the retry is pressed", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={failedTurn()} fetchJson={fetchJson} />);

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));

    // Through the submission hook, not some second path: a retry is an ordinary turn and has to
    // be subject to the same rate limit and the same optimistic message as anything typed into
    // the box. It carries the chosen model too — retrying on a different one silently is the
    // worst version of this control, since the turn that failed and the turn that replaces it
    // would cost different amounts for no stated reason.
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.message).toBe("build me a todo list");
  });

  it("keeps the dashboard model selected after sending its first prompt", async () => {
    stashFirstPrompt(PROJECT_ID, {
      text: "build me a todo list",
      model: "opus",
    });

    render(
      <LiveChatPane
        projectId={PROJECT_ID}
        sessionId={SESSION_ID}
        log={failedTurn()}
        fetchJson={fetchJson}
      />,
    );

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]?.model).toBe("opus");
    expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Opus");
  });

  it("sends the effort picked in the composer with the next turn, and keeps it after", async () => {
    render(<LiveChatPane sessionId={SESSION_ID} log={failedTurn()} fetchJson={fetchJson} />);

    fireEvent.click(await screen.findByRole("button", { name: /^Model/ }));
    fireEvent.click(screen.getByRole("radio", { name: "Extra high" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "add a dark theme" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    // No line was picked, so none is named and the server's default for this caller stands.
    expect(turns[0]).toEqual({ message: "add a dark theme", effort: "xhigh" });
    expect(screen.getByRole("button", { name: /^Model/ })).toHaveAccessibleDescription(
      "Sol, Extra high effort",
    );
  });

  it("draws no seam and no away card, however much happened since the last visit", async () => {
    // A cursor from an earlier visit, written before this was removed, sits behind a failure —
    // exactly what used to draw both. Neither belongs in the chat any more.
    window.localStorage.setItem(`nap.seen.${SESSION_ID}`, "2");

    render(<LiveChatPane sessionId={SESSION_ID} log={failedTurn()} fetchJson={fetchJson} />);

    expect(await screen.findByText(/build me a todo list/)).toBeInTheDocument();
    expect(screen.queryByText(/new since you were last here/i)).toBeNull();
    expect(screen.queryByRole("region", { name: /while you were away/i })).toBeNull();
    // Nor does it keep tracking where reading stopped.
    expect(window.localStorage.getItem(`nap.seen.${SESSION_ID}`)).toBe("2");
  });

  it("draws no job card over the conversation", async () => {
    const job = jobLog();
    const events = [
      ev("user.message", { text: "build me a todo list" }, 1),
      job.opened(),
      job.at("verification.started", { jobId: JOB_ID }),
    ];

    render(
      <LiveChatPane
        sessionId={SESSION_ID}
        log={{ ...failedTurn(), events, lastSeq: events.length, jobs: jobView(events) }}
        fetchJson={fetchJson}
      />,
    );

    expect(await screen.findByText(/build me a todo list/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /job status/i })).toBeNull();
    expect(screen.queryByText(/nothing committed yet/i)).toBeNull();
  });
});

it("shares reconciled legacy activity with composer, Context and the visible clock", async () => {
  vi.useFakeTimers();
  const onActivity = vi.fn();
  const legacyTurn = "00000000-0000-4000-8000-000000000090";
  const events = [
    ev("agent.message", { text: "Original response" }, 1),
    ev("user.message", { text: "Legacy repair" }, 2, { turnId: legacyTurn }),
    ev("turn.started", { source: "verification" }, 3, { turnId: legacyTurn }),
  ];
  const log = { ...failedTurn(), events, lastSeq: 3, jobs: jobView(events) };
  const view = render(
    <LiveChatPane
      sessionId={SESSION_ID}
      log={log}
      onActivity={onActivity}
      fetchJson={async (url, init) => {
        if (url.includes("/activity"))
          return Response.json({ sessionId: SESSION_ID, throughSeq: 3, active: false });
        return fetchJson(url, init);
      }}
    />,
  );
  try {
    expect(screen.getByRole("status", { name: "Agent is working" })).toBeInTheDocument();
    // Working: what is typed now steers the running turn rather than starting one.
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute(
      "placeholder",
      expect.stringMatching(/next step/),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.queryByRole("status", { name: "Agent is working" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "Message" })).not.toHaveAttribute(
      "placeholder",
      expect.stringMatching(/next step/),
    );
    expect(onActivity).toHaveBeenLastCalledWith({
      sessionId: SESSION_ID,
      running: false,
      idleThroughSeq: 3,
    });
    fireEvent.click(screen.getByLabelText("Context, usage not reported"));
    expect(screen.getByRole("button", { name: "Compact context" })).toBeEnabled();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it("wires Fix it to a normal turn without repairing on a failed test event", async () => {
  const goal = "Save notes";
  const testTurn = "00000000-0000-4000-8000-000000000099";
  const events = [
    ev("test.started", { jobId: JOB_ID, objective: goal, commitSha: "abcdef1" }, 1, {
      turnId: testTurn,
    }),
    ev(
      "test.annotation",
      {
        annotation: {
          type: "assertion",
          id: "save",
          expectation: "The saved note appears",
          result: "failed",
        },
        timeMs: 1000,
      },
      2,
      { turnId: testTurn },
    ),
    ev(
      "turn.completed",
      { commitSha: null, usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 1 },
      3,
      { turnId: testTurn },
    ),
    ev(
      "test.completed",
      { jobId: JOB_ID, status: "completed", counts: { passed: 0, failed: 1, untested: 0 } },
      4,
      { turnId: testTurn },
    ),
  ];
  const log: SessionLog = { ...failedTurn(), events, lastSeq: 4, jobs: jobView(events) };
  render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={fetchJson} />);
  expect(turns).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Fix it" }));
  await waitFor(() => expect(turns).toHaveLength(1));
  expect(turns[0]?.message).toContain("The saved note appears");
  // Named as data, so the job it opens is judged by this test's goal and not by the prompt.
  expect(turns[0]?.fixesTest).toBe(testTurn);
});

it("shows app-test progress at the clicked card before any stream event arrives", async () => {
  const events = [
    ev("job.started", { jobId: JOB_ID, objective: "Save notes" }, 1),
    ev(
      "turn.completed",
      { commitSha: "abc", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 1 },
      2,
    ),
    ev("job.checkpointed", { jobId: JOB_ID, commitSha: "abc" }, 3),
    ev("job.completed", { jobId: JOB_ID, outcome: "verified" }, 4),
  ];
  let accept: ((response: Response) => void) | undefined;
  const http = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/models")) return Response.json({ ...MODELS, fallback: "opus" });
    if (url.endsWith("/tests"))
      return new Promise<Response>((resolve) => {
        accept = resolve;
      });
    return fetchJson(url, init);
  };
  const view = render(
    <LiveChatPane
      sessionId={SESSION_ID}
      log={{ ...failedTurn(), events, lastSeq: 4, jobs: jobView(events) }}
      fetchJson={http}
    />,
  );
  const button = await screen.findByRole("button", { name: "Test the app" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(screen.getByRole("status", { name: "App test progress" })).toHaveTextContent(
    "Starting app test…",
  );
  expect(screen.getByRole("button", { name: "Test the app" })).toBeDisabled();
  await act(async () => {
    accept?.(
      Response.json(
        { accepted: true, requestId: "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" },
        { status: 202 },
      ),
    );
  });
  expect(screen.getByRole("status", { name: "App test progress" })).toHaveTextContent(
    "Starting app test…",
  );
  const started = ev(
    "test.started",
    { jobId: JOB_ID, commitSha: "abc", objective: "Save notes" },
    5,
    { turnId: "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" },
  );
  view.rerender(
    <LiveChatPane
      sessionId={SESSION_ID}
      log={{ ...failedTurn(), events: [...events, started], lastSeq: 5, jobs: jobView(events) }}
      fetchJson={http}
    />,
  );
  expect(screen.getByRole("status", { name: "App test progress" })).toHaveTextContent(
    "Testing the app…",
  );
});

it.each(["openai/gpt-oss-20b:free", undefined])(
  "starts a default app test on the owner's Anthropic key's default line, free model %s",
  async (freeModel) => {
    const policy: ModelPolicy = {
      versionOf: (line) => (line === "opus" ? "anthropic/claude-opus-5.5" : "vendor/other"),
      freeModel,
      freeEffort: "medium",
    };
    const key = { platform: "anthropic", apiKey: "owner-test-key" } as const;
    const models = createApp({
      logger: createLogger({ level: "silent" }, { write: () => {} }),
      authenticate: async () => ({ userId: "owner", isAnonymous: false }),
      stream: {
        store: new InMemoryEventStore(),
        bus: new InMemoryEventBus(),
        upgradeWebSocket: async () => new Response(null),
      },
      models: {
        policy,
        isNew: () => false,
        keys: async () => ({
          userId: "owner",
          platform: "anthropic",
          ciphertext: "sealed",
          iv: "iv",
          hint: "sk-ant-test",
          updatedAt: "2026-10-24T00:00:00Z",
        }),
      },
    });
    const submitted: unknown[] = [];
    const admitted: ReturnType<typeof resolveTurnAccess>[] = [];
    const http = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/models")) return models.request("/models");
      if (url.endsWith("/tests")) {
        const body: unknown = JSON.parse(String(init?.body));
        submitted.push(body);
        const requested =
          typeof body === "object" &&
          body !== null &&
          "model" in body &&
          typeof body.model === "string"
            ? body.model
            : undefined;
        const access = resolveTurnAccess({ requested, key, policy });
        admitted.push(access);
        return access.ok
          ? Response.json(
              { accepted: true, requestId: "e7a1c2d3-4b5a-4c6d-8e9f-0a1b2c3d4e5f" },
              { status: 202 },
            )
          : Response.json({ error: access.message, code: access.code }, { status: 400 });
      }
      return fetchJson(url, init);
    };
    const events = [
      ev("job.started", { jobId: JOB_ID, objective: "Save notes" }, 1),
      ev(
        "turn.completed",
        { commitSha: "abc", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 1 },
        2,
      ),
      ev("job.checkpointed", { jobId: JOB_ID, commitSha: "abc" }, 3),
      ev("job.completed", { jobId: JOB_ID, outcome: "verified" }, 4),
    ];
    render(
      <LiveChatPane
        sessionId={SESSION_ID}
        log={{ ...failedTurn(), events, lastSeq: 4, jobs: jobView(events) }}
        fetchJson={http}
      />,
    );
    const button = await screen.findByRole("button", { name: "Test the app" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted).toEqual([{ jobId: JOB_ID, model: "opus" }]);
    expect(admitted).toEqual([
      {
        ok: true,
        model: "anthropic/claude-opus-5.5",
        effort: "medium",
        line: "opus",
        credentials: key,
      },
    ]);
  },
);

describe("LiveChatPane showing a prompt the dashboard already started", () => {
  // The dashboard's composer starts a project with its prompt already admitted as the first
  // queued request (`POST /sessions/start`), then opens the workspace. The workspace has nothing
  // of it until the log is replayed; these are about the bubble it draws meanwhile.
  const REQUEST = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
  const OTHER_REQUEST = "6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e";
  const OTHER_PROJECT = "4e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192";
  const TEXT = "Build a habit tracker";

  const handOff = (projectId = PROJECT_ID) =>
    handOffStartedPrompt({ projectId, sessionId: SESSION_ID, requestId: REQUEST, text: TEXT });

  /** The fake server, recording every POST, with the started request in the state a test sets. */
  function server(state: "queued" | "running" | "done" | "failed" | "orphaned" = "queued") {
    const posts: string[] = [];
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === "POST") posts.push(url);
      if (url.endsWith(`/sessions/${SESSION_ID}/turns/${REQUEST}`))
        return Response.json({ id: REQUEST, state });
      return fetchJson(url, init);
    };
    return { posts, fetch };
  }

  /** The project record is still on its way: no session, and so no log asked for. */
  const arriving: SessionLog = { ...failedTurn(), events: [], lastSeq: 0, replayed: false };
  const replayed = (events: SessionLog["events"]): SessionLog => ({
    ...arriving,
    events,
    lastSeq: events.length,
    replayed: true,
    jobs: jobView(events),
  });
  const logged = (turnId: string) => [
    ev("user.message", { text: TEXT }, 1, { turnId }),
    ev("turn.started", { source: "user" }, 2, { turnId }),
  ];
  const pane = (
    sessionId: string | undefined,
    log: SessionLog,
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
    projectId = PROJECT_ID,
  ) => <LiveChatPane projectId={projectId} sessionId={sessionId} log={log} fetchJson={fetch} />;
  const conversation = () => within(screen.getByRole("region", { name: "Conversation" }));
  const bubbles = () => conversation().queryAllByText(TEXT);
  /** Calls `onPaint` in every commit it is part of, after the DOM is written, before effects. */
  function Painted({ onPaint }: { onPaint: () => void }) {
    useLayoutEffect(() => {
      onPaint();
    });
    return null;
  }

  it("shows it before the project or its log has arrived, once, and never sends it", async () => {
    handOff();
    const net = server();

    const view = render(pane(undefined, arriving, net.fetch));
    expect(bubbles()).toHaveLength(1);
    expect(screen.queryByRole("status", { name: /loading this conversation/i })).toBeNull();
    // Taken: coming back to the project later must not draw it again.
    expect(peekStartedPrompt(PROJECT_ID)).toBeUndefined();

    // The project record arrives; the log is still being replayed.
    view.rerender(pane(SESSION_ID, arriving, net.fetch));
    await act(async () => {});
    expect(bubbles()).toHaveLength(1);

    // The replay brings the request's own prompt, which takes the bubble's place.
    view.rerender(pane(SESSION_ID, replayed(logged(REQUEST)), net.fetch));
    expect(bubbles()).toHaveLength(1);
    await act(async () => {});
    expect(bubbles()).toHaveLength(1);
    // It was admitted by the dashboard; sending it from here would queue the same turn twice.
    expect(net.posts.filter((url) => url.includes("/turns"))).toEqual([]);
  });

  it("is never drawn twice when the first replay already has the prompt", async () => {
    handOff();
    const net = server();

    // What each commit put in the document, read before any effect of that commit runs: `act`
    // flushes effects before a test can look, so a bubble drawn twice for one frame would
    // otherwise be invisible here and visible in a browser.
    const painted: number[] = [];
    const probed = (node: ReactNode) => (
      <>
        {node}
        <Painted onPaint={() => painted.push(bubbles().length)} />
      </>
    );

    const view = render(probed(pane(undefined, arriving, net.fetch)));
    expect(bubbles()).toHaveLength(1);
    view.rerender(probed(pane(SESSION_ID, replayed(logged(REQUEST)), net.fetch)));
    await act(async () => {});
    expect(bubbles()).toHaveLength(1);
    expect(painted).toEqual([1, 1]);
    expect(net.posts.filter((url) => url.includes("/turns"))).toEqual([]);
  });

  it("is not retired by a different request that happens to say the same thing", async () => {
    handOff();
    const net = server();

    render(pane(SESSION_ID, replayed(logged(OTHER_REQUEST)), net.fetch));
    await act(async () => {});
    // The log's copy belongs to another turn, so the started prompt is still on its way.
    expect(bubbles()).toHaveLength(2);
  });

  it.each(["failed", "orphaned"] as const)(
    "is retired when its request ends %s without ever writing a prompt",
    async (state) => {
      // A queued request cancelled before it started has no event at all: only its own status
      // says it is over, and without that the bubble would wait forever.
      handOff();
      const net = server(state);

      render(pane(SESSION_ID, replayed([]), net.fetch));
      expect(bubbles()).toHaveLength(1);
      await waitFor(() => expect(bubbles()).toHaveLength(0), { timeout: 3000 });
      expect(net.posts.filter((url) => url.includes("/turns"))).toEqual([]);
    },
  );

  it("starts the composer on the model and effort the dashboard sent it with", async () => {
    // The dashboard's pick is part of the prompt; the turns after it should go out on the same
    // line unless the user changes it here.
    handOffStartedPrompt({
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      requestId: REQUEST,
      text: TEXT,
      model: "opus",
      effort: "high",
    });

    render(pane(undefined, arriving, server().fetch));
    expect(await screen.findByRole("button", { name: /^Model/ })).toHaveAccessibleDescription(
      "Opus, High effort",
    );
  });

  it("draws one started with media once, and never sends it across effects and remounts", async () => {
    handOffStartedPrompt({
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      requestId: REQUEST,
      text: FIRST_PROMPT.text,
      attachments: FIRST_PROMPT.attachments,
    });
    const net = server();
    const strict = <StrictMode>{pane(SESSION_ID, replayed([]), net.fetch)}</StrictMode>;

    const view = render(strict);
    await act(async () => {});
    expect(conversation().getAllByText(FIRST_PROMPT.text)).toHaveLength(1);
    // The composer is for the next message, not this one.
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    view.rerender(strict);
    view.unmount();
    render(strict);
    await act(async () => {});
    expect(net.posts.filter((url) => url.includes("/turns"))).toEqual([]);
  });

  it("never puts the started prompt back in the composer when a later retry is refused", async () => {
    // A refusal restores what the user was sending. The started prompt is not that: it was
    // admitted before the workspace opened, and putting it back would invite sending it twice.
    handOffStartedPrompt({
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      requestId: REQUEST,
      text: FIRST_PROMPT.text,
      attachments: FIRST_PROMPT.attachments,
    });
    const posted: unknown[] = [];
    const refuse = async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST" || !url.endsWith("/turns")) return server().fetch(url, init);
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ error: "try again" }, { status: 429 });
    };
    const events = [
      ev("user.message", { text: FIRST_PROMPT.text, attachments: FIRST_PROMPT.attachments }, 1, {
        turnId: REQUEST,
      }),
      ev("turn.started", { source: "user" }, 2, { turnId: REQUEST }),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 3, {
        turnId: REQUEST,
      }),
      ev("user.message", { text: "A later unrelated prompt" }, 4),
      ev("turn.started", { source: "user" }, 5),
      ev("turn.failed", { reason: "sandbox_unavailable", message: "no capacity" }, 6),
    ];

    render(pane(SESSION_ID, replayed(events), refuse));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled());
    fireEvent.click(screen.getAllByRole("button", { name: /try again/i })[1]!);
    await screen.findByRole("alert");
    await act(async () => {});
    expect(posted).toEqual([{ message: "A later unrelated prompt" }]);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Remove pasted.png" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove flow.webm" })).not.toBeInTheDocument();
  });

  it("ignores one started for another project, and leaves it for that project", async () => {
    handOff(OTHER_PROJECT);
    const net = server();

    render(pane(undefined, arriving, net.fetch));
    await act(async () => {});
    expect(bubbles()).toHaveLength(0);
    expect(screen.getByRole("status", { name: /loading this conversation/i })).toBeInTheDocument();
    expect(peekStartedPrompt(OTHER_PROJECT)).toMatchObject({ text: TEXT });
  });

  it("is the only early bubble, even beside a front-page prompt nobody has sent", async () => {
    handOff();
    stashFirstPrompt(PROJECT_ID, { text: "An unsent front-page prompt" });

    render(pane(undefined, arriving, server().fetch));
    expect(bubbles()).toHaveLength(1);
    expect(conversation().queryByText("An unsent front-page prompt")).toBeNull();
  });
});

describe("LiveChatPane computer recovery", () => {
  afterEach(() => vi.restoreAllMocks());

  it("clears the previous session's pause before the new recovery read answers", async () => {
    const http = async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/sessions/${SESSION_ID}/computer/recovery`))
        return Response.json({ stuck: true, abandonableAt: 0 });
      if (url.endsWith(`/sessions/${OTHER_SESSION_ID}/computer/recovery`))
        return new Promise<Response>(() => {});
      return fetchJson(url, init);
    };
    const log = failedTurn();
    const view = render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={http} />);
    await screen.findByRole("region", { name: "Computer paused" });
    const nextLog = {
      ...log,
      events: log.events.map((event) => ({ ...event, sessionId: OTHER_SESSION_ID })),
    };
    view.rerender(<LiveChatPane sessionId={OTHER_SESSION_ID} log={nextLog} fetchJson={http} />);
    expect(screen.queryByRole("region", { name: "Computer paused" })).toBeNull();
  });

  it("keeps a late abandon result out of the newly selected idle session", async () => {
    let finish: (response: Response) => void = () => {};
    const abandoning = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const http = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/sessions/${SESSION_ID}/computer/recovery`))
        return Response.json({ stuck: true, abandonableAt: 0 });
      if (url.endsWith(`/sessions/${OTHER_SESSION_ID}/computer/recovery`))
        return Response.json({ stuck: false });
      if (url.endsWith(`/sessions/${SESSION_ID}/computer/abandon`)) return abandoning;
      return fetchJson(url, init);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const log = failedTurn();
    const view = render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={http} />);
    fireEvent.click(await screen.findByRole("button", { name: "Abandon this computer" }));
    expect(screen.getByRole("button", { name: "Abandoning…" })).toBeDisabled();
    expect(
      http.mock.calls.some(([url, init]) => url.endsWith("/abandon") && init?.method === "POST"),
    ).toBe(true);
    const nextLog = {
      ...log,
      events: log.events.map((event) => ({ ...event, sessionId: OTHER_SESSION_ID })),
    };
    view.rerender(<LiveChatPane sessionId={OTHER_SESSION_ID} log={nextLog} fetchJson={http} />);
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Computer paused" })).toBeNull();
    await act(async () => finish(Response.json({ outcome: "abandoned" })));
    expect(screen.queryByRole("region", { name: "Computer paused" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  async function latePause(readerAt: (bottom: number) => number) {
    let answer: (response: Response) => void = () => {};
    const recovery = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const http = async (url: string, init?: RequestInit) =>
      url.endsWith("/computer/recovery") ? recovery : fetchJson(url, init);
    const log = failedTurn();
    const view = render(<LiveChatPane sessionId={SESSION_ID} log={log} fetchJson={http} />);
    await screen.findByRole("button", { name: "Model" });
    const timeline = screen.getByRole("region", { name: "Conversation" });
    let top = 0;
    Object.defineProperties(timeline, {
      scrollHeight: {
        configurable: true,
        get: () =>
          1800 + (screen.queryByRole("region", { name: "Computer paused" }) === null ? 0 : 200),
      },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (next: number) => {
          top = next;
        },
      },
    });
    const events = [
      ...log.events,
      ev("system.notice", { level: "info", text: "Connection restored." }, 4),
    ];
    const settled = { ...log, events, lastSeq: 4, jobs: jobView(events) };
    view.rerender(<LiveChatPane sessionId={SESSION_ID} log={settled} fetchJson={http} />);
    expect(top).toBe(1200);
    top = readerAt(1200);
    await act(async () => answer(Response.json({ stuck: true, abandonableAt: 0 })));
    expect(screen.getByRole("region", { name: "Computer paused" })).toBeDefined();
    return top;
  }

  it("keeps the reader at the bottom when recovery appears after the transcript settles", async () => {
    expect(await latePause((bottom) => bottom)).toBe(1400);
  });

  it("keeps a reader's scrolled-up position when recovery appears after the transcript settles", async () => {
    expect(await latePause(() => 400)).toBe(400);
  });
});

describe("LiveChatPane steering a running turn", () => {
  const running = (): SessionLog => {
    const events = [
      ev("user.message", { text: "Build a notes app" }, 1),
      ev("turn.started", { source: "user" }, 2),
    ];
    return { ...failedTurn(), events, lastSeq: 2, jobs: jobView(events) };
  };

  it("takes no second message while the first is still on its way", async () => {
    // One submission is tracked at a time. A second sent now would take the first one's place on
    // screen, and if the first then failed, its words would be lost without a word said.
    const steers: string[] = [];
    let answer: (response: Response) => void = () => {};
    const server = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/steers") && init?.method === "POST") {
        steers.push((JSON.parse(String(init.body)) as { message: string }).message);
        return await new Promise<Response>((resolve) => {
          answer = resolve;
        });
      }
      return fetchJson(url, init);
    };
    render(<LiveChatPane sessionId={SESSION_ID} log={running()} fetchJson={server} />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(box).toBeEnabled());

    fireEvent.change(box, { target: { value: "Use Postgres instead" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the running turn" }));
    await waitFor(() => expect(steers).toEqual(["Use Postgres instead"]));

    await waitFor(() => expect(box).toBeDisabled());
    expect(
      screen.queryByRole("button", { name: "Send to the running turn" }),
    ).not.toBeInTheDocument();
    fireEvent.change(box, { target: { value: "and add tags" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(steers).toEqual(["Use Postgres instead"]);

    await act(async () => {
      answer(Response.json({ accepted: true, requestId: crypto.randomUUID(), as: "steer" }));
    });
  });

  it("sends a message into the running turn and shows it waiting, once", async () => {
    const steers: { id: string; message: string }[] = [];
    const server = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/steers") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { id: string; message: string };
        steers.push(body);
        return Response.json({ accepted: true, requestId: body.id, as: "steer" }, { status: 202 });
      }
      return fetchJson(url, init);
    };
    const view = render(<LiveChatPane sessionId={SESSION_ID} log={running()} fetchJson={server} />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(box).toBeEnabled());

    fireEvent.change(box, { target: { value: "Use Postgres instead" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the running turn" }));

    await waitFor(() => expect(steers).toHaveLength(1));
    expect(turns).toEqual([]);
    const waiting = await screen.findByRole("group", { name: "Sent while the agent worked" });
    expect(waiting).toHaveTextContent("Use Postgres instead");

    // The log catches up: the waiting message is the log's now, and there is still only one.
    const log = running();
    const events = [
      ...log.events,
      ev("steer.received", { steerId: steers[0]?.id ?? "", text: "Use Postgres instead" }, 3),
    ];
    view.rerender(
      <LiveChatPane
        sessionId={SESSION_ID}
        log={{ ...log, events, lastSeq: 3, jobs: jobView(events) }}
        fetchJson={server}
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByRole("group", { name: "Sent while the agent worked" })).toHaveLength(1),
    );
    expect(screen.getByRole("group", { name: "Sent while the agent worked" })).toHaveTextContent(
      "Waiting for the agent's next step",
    );
  });
  it("shows a message that fell back to a turn as the next message, not as a steer", async () => {
    // The server could not join it to the running turn, so it queued it as a turn of its own: on
    // screen it is the message waiting to be the next turn, and nothing more can be sent until
    // that turn starts.
    const steers: string[] = [];
    const server = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/steers") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { id: string; message: string };
        steers.push(body.message);
        return Response.json({ accepted: true, requestId: body.id, as: "turn" }, { status: 202 });
      }
      return fetchJson(url, init);
    };
    render(<LiveChatPane sessionId={SESSION_ID} log={running()} fetchJson={server} />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(box).toBeEnabled());

    fireEvent.change(box, { target: { value: "Use Postgres instead" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the running turn" }));

    await waitFor(() => expect(steers).toEqual(["Use Postgres instead"]));
    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Sent while the agent worked" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Use Postgres instead")).toBeInTheDocument();
    expect(box).toBeDisabled();
    expect(turns).toEqual([]);
  });

  it.each([false, true])(
    "offers an unread steer back with its original planning intent (%s)",
    async (planning) => {
      // The log alone still shows the turn running, with the steer waiting on it. What says the
      // turn is over is the server's activity read, and only that can turn the steer into one that
      // was never sent.
      const events = [
        ev(
          "user.message",
          {
            text: "Build a notes app",
            ...(planning ? { plan: { intent: "propose" as const } } : {}),
          },
          1,
        ),
        ev("turn.started", { source: "user" }, 2),
        ev("steer.received", { steerId: crypto.randomUUID(), text: "Use Postgres instead" }, 3),
      ];
      const server = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/activity"))
          return Response.json({ sessionId: SESSION_ID, throughSeq: 3, active: false });
        return fetchJson(url, init);
      };
      render(
        <LiveChatPane
          sessionId={SESSION_ID}
          log={{ ...running(), events, lastSeq: 3, jobs: jobView(events) }}
          fetchJson={server}
        />,
      );
      expect(
        await screen.findByRole("group", { name: "Sent while the agent worked" }),
      ).toHaveTextContent("Waiting for the agent's next step");

      await waitFor(
        () =>
          expect(
            screen.getByRole("group", { name: "Sent while the agent worked" }),
          ).toHaveTextContent("Not sent: nothing read it before the turn ended."),
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
      await waitFor(() =>
        expect(turns.map((turn) => turn.message)).toEqual(["Use Postgres instead"]),
      );
      expect(turns[0]?.plan).toEqual(planning ? { intent: "propose" } : undefined);
    },
  );
});
