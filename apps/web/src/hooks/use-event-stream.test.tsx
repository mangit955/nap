import type { NapEvent } from "@nap/shared/events";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sockets } from "../testing/fake-socket.ts";
import { forgetAllLogs, recallLog } from "./remembered-logs.ts";
import { BACKOFF, LIVE_BATCH_MS, useEventStream } from "./use-event-stream.ts";

/**
 * A `.tsx` file with no JSX in it, deliberately: the `web` vitest project globs `*.test.tsx`,
 * and the same file named `.test.ts` would be collected by `unit`, which has no DOM. A test in
 * the wrong project is not collected at all.
 *
 * Everything here runs against a fake socket and fake timers, so the reconnect curve is
 * asserted in milliseconds rather than waited out.
 */

const SESSION = "0b7f8f1e-3c2a-4d5b-9e6f-1a2b3c4d5e6f";
const OTHER_SESSION = "1c8f9f2e-4d3b-4e6c-8f7a-2b3c4d5e6f70";
const TURN = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const URL_BASE = "ws://api.test";

function event(seq: number, text: string, sessionId = SESSION): NapEvent {
  return {
    type: "agent.message",
    sessionId,
    turnId: TURN,
    seq,
    createdAt: "2026-08-09T12:00:00.000Z",
    payload: { text },
  };
}

function render(net: ReturnType<typeof sockets>) {
  return renderWith(net, SESSION);
}

/** Separate from `render` because a default parameter cannot express "explicitly no session". */
function renderWith(net: ReturnType<typeof sockets>, sessionId: string | undefined) {
  return renderHook(
    ({ id }: { id: string | undefined }) =>
      useEventStream({ sessionId: id, baseUrl: URL_BASE, createSocket: net.createSocket }),
    { initialProps: { id: sessionId } },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("connecting", () => {
  it("opens the session's stream from the beginning", () => {
    const net = sockets();
    const { result } = render(net);

    const url = new URL(net.latest.url);
    expect(url.pathname).toBe("/ws");
    expect(url.searchParams.get("sessionId")).toBe(SESSION);
    expect(url.searchParams.get("seq")).toBe("0");
    expect(url.searchParams.get("repairOwnership")).toBe("1");
    expect(url.searchParams.get("usageCacheSplit")).toBe("1");
    expect(url.searchParams.get("turnBudget")).toBe("1");
    expect(result.current.status).toBe("connecting");
  });

  it("reports an open connection", () => {
    const net = sockets();
    const { result } = render(net);

    act(() => net.latest.open());

    expect(result.current.status).toBe("open");
  });

  it("opens nothing without a session, and connects once one arrives", () => {
    const net = sockets();
    const { result, rerender } = renderWith(net, undefined);

    expect(net.opened).toHaveLength(0);
    expect(result.current.status).toBe("idle");

    rerender({ id: SESSION });

    expect(net.opened).toHaveLength(1);
  });

  it("collects events in the order they arrive", () => {
    const net = sockets();
    const { result } = render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(result.current.lastSeq).toBe(2);
  });
});

describe("reconnecting", () => {
  it("resumes from the last seq it received", () => {
    // The point of the whole hook: the server replays from `seq`, so a reconnect that forgot
    // its place would either duplicate the transcript or lose the middle of it.
    vi.useFakeTimers();
    const net = sockets();
    render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.deliver({ type: "event", event: event(3, "three") });
      net.latest.drop();
    });
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));

    expect(net.opened).toHaveLength(2);
    expect(net.seqOf(1)).toBe("3");
    expect(new URL(net.latest.url).searchParams.get("repairOwnership")).toBe("1");
    expect(new URL(net.latest.url).searchParams.get("usageCacheSplit")).toBe("1");
    expect(new URL(net.latest.url).searchParams.get("turnBudget")).toBe("1");
  });

  it("keeps the transcript across a reconnect and absorbs the replay overlap", () => {
    vi.useFakeTimers();
    const net = sockets();
    const { result } = render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.drop();
    });
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    act(() => {
      net.latest.open();
      // A server replaying one event further back than needed must not double it.
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.deliver({ type: "event", event: event(3, "three") });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("waits longer after each failure and then stops growing", () => {
    vi.useFakeTimers();
    const net = sockets();
    const { result } = render(net);

    const expected = [500, 1000, 2000, 4000, 8000, 10_000, 10_000];

    for (const [attempt, delay] of expected.entries()) {
      const before = net.opened.length;
      act(() => net.latest.drop());
      expect(result.current.status).toBe("reconnecting");

      // Nothing may happen early: a shorter wait than this is the bug that turns a server
      // restart into a retry storm.
      act(() => void vi.advanceTimersByTime(delay - 1));
      expect(net.opened).toHaveLength(before);

      act(() => void vi.advanceTimersByTime(1));
      expect(net.opened).toHaveLength(before + 1);
      expect(attempt).toBeLessThan(expected.length);
    }
  });

  it("caps the delay rather than growing without bound", () => {
    expect(BACKOFF.maxMs).toBe(10_000);
    expect(BACKOFF.initialMs).toBe(500);
  });

  it("starts over from the shortest delay once a connection succeeds", () => {
    vi.useFakeTimers();
    const net = sockets();
    render(net);

    // Two failures push the delay up …
    act(() => net.latest.drop());
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    act(() => net.latest.drop());
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs * 2));

    // … then a connection that actually opens resets it.
    act(() => net.latest.open());
    act(() => net.latest.drop());

    const before = net.opened.length;
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    expect(net.opened).toHaveLength(before + 1);
  });
});

describe("what it accepts", () => {
  it("ignores an event it has already seen", () => {
    const net = sockets();
    const { result } = render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.deliver({ type: "event", event: event(2, "two again") });
      net.latest.deliver({ type: "event", event: event(1, "one again") });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it("ignores an event belonging to another session", () => {
    // Nothing should route another chat's events here, but a stale socket after a session
    // switch would, and a transcript with someone else's messages in it is worse than a gap.
    const net = sockets();
    const { result } = render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "mine") });
      net.latest.deliver({ type: "event", event: event(2, "theirs", OTHER_SESSION) });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.payload)).toEqual([{ text: "mine" }]);
  });

  it("survives a frame it cannot parse and one it can but does not carry an event", () => {
    const net = sockets();
    const { result } = render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver("not json");
      net.latest.deliver('{"type":"unknown"}');
      net.latest.deliver({ type: "error", message: "seq: must be a non-negative integer" });
      net.latest.deliver({ type: "event", event: event(1, "still working") });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.seq)).toEqual([1]);
    expect(result.current.status).toBe("open");
    expect(net.latest.closed).toBe(false);
  });
});

it("refuses an event frame whose event breaks the contract", () => {
  // The frame parses as JSON and says it is an event, which is all the checks above it look at.
  // Only the schema stands between a broken event and a transcript that renders it — and taking
  // its `seq` would then drop the real event with that number as a duplicate.
  const net = sockets();
  const { result } = render(net);

  act(() => {
    net.latest.open();
    net.latest.deliver(JSON.stringify({ type: "event", event: { ...event(1, "x"), payload: {} } }));
    net.latest.deliver(
      JSON.stringify({ type: "event", event: { ...event(1, "x"), createdAt: "yesterday" } }),
    );
    net.latest.deliver({ type: "event", event: event(1, "the real one") });
    net.latest.deliver({ type: "ready" });
  });

  expect(result.current.events.map((e) => e.payload)).toEqual([{ text: "the real one" }]);
});

describe("heartbeat", () => {
  it("answers a ping, or the server hangs up", () => {
    // The server closes a connection that has sent nothing for its timeout window. Without
    // this reply the stream dies every two and a half minutes and reconnects forever.
    const net = sockets();
    render(net);
    act(() => net.latest.open());
    // Whatever the socket said on opening is not a reply to anything.
    const before = net.latest.sent.length;

    act(() => net.latest.deliver({ type: "ping" }));

    expect(net.latest.frames.slice(before)[0]).toEqual({ type: "pong" });
  });

  it("says somebody is looking, beside the pong, while the page is visible", () => {
    // What keeps the sandbox from being reaped out from under someone reading their code or
    // clicking round the preview, which writes nothing else the server could see.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const net = sockets();
    render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ping" });
    });

    // The first is the socket opening; the pair after it is the reply to the ping.
    expect(net.latest.frames).toEqual([{ type: "viewing" }, { type: "pong" }, { type: "viewing" }]);
  });

  it("only answers the heartbeat while the page is hidden", () => {
    // A background tab is still connected, and must stay so, but nobody is looking at it: a
    // forgotten tab must not keep paying for a sandbox.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const net = sockets();
    render(net);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ping" });
    });

    expect(net.latest.frames).toEqual([{ type: "pong" }]);
  });

  it("says nothing in reply to an event", () => {
    const net = sockets();
    render(net);
    act(() => net.latest.open());
    const before = [...net.latest.sent];

    act(() => net.latest.deliver({ type: "event", event: event(1, "one") }));

    expect(net.latest.sent).toEqual(before);
  });
});

describe("saying somebody is looking without waiting for a ping", () => {
  /*
   * The first ping is half a minute after a socket opens. Someone who has just opened a project,
   * or come back to its tab, is exactly who a sweep in that half minute would take the sandbox
   * from — so the signal goes out on opening and on becoming visible, not only beside a pong.
   */
  function visibility(initial: DocumentVisibilityState) {
    return vi.spyOn(document, "visibilityState", "get").mockReturnValue(initial);
  }
  function becomeVisible(spy: ReturnType<typeof visibility>) {
    spy.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("says so the moment a visible tab's socket opens", () => {
    visibility("visible");
    const net = sockets();
    render(net);

    act(() => net.latest.open());

    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("says nothing on opening while hidden, then says so on becoming visible", () => {
    const spy = visibility("hidden");
    const net = sockets();
    render(net);

    act(() => net.latest.open());
    expect(net.latest.sent).toEqual([]);

    act(() => becomeVisible(spy));

    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("says nothing on becoming hidden", () => {
    const spy = visibility("visible");
    const net = sockets();
    render(net);
    act(() => net.latest.open());

    act(() => {
      spy.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("says nothing on a socket that has not opened yet", () => {
    // A socket still connecting throws on `send`; this one has nobody listening yet anyway.
    const spy = visibility("hidden");
    const net = sockets();
    render(net);

    act(() => becomeVisible(spy));
    expect(net.latest.sent).toEqual([]);

    act(() => net.latest.open());
    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("says nothing on a dropped socket, nor on its replacement before that opens", () => {
    vi.useFakeTimers();
    const spy = visibility("visible");
    const net = sockets();
    render(net);
    act(() => net.latest.open());
    const dropped = net.latest;
    act(() => dropped.drop());

    act(() => becomeVisible(spy));
    expect(dropped.frames).toEqual([{ type: "viewing" }]);

    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    expect(net.opened).toHaveLength(2);
    act(() => becomeVisible(spy));
    expect(net.latest.sent).toEqual([]);
    expect(dropped.frames).toEqual([{ type: "viewing" }]);

    act(() => net.latest.open());
    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("stops listening once the component goes away", () => {
    const spy = visibility("visible");
    const net = sockets();
    const { unmount } = render(net);
    act(() => net.latest.open());

    unmount();
    act(() => becomeVisible(spy));

    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("speaks only for the current session once the session changes", () => {
    const spy = visibility("visible");
    const net = sockets();
    const { rerender } = render(net);
    act(() => net.latest.open());
    const previous = net.latest;

    rerender({ id: OTHER_SESSION });
    act(() => becomeVisible(spy));

    expect(previous.frames).toEqual([{ type: "viewing" }]);
    expect(net.latest).not.toBe(previous);
    expect(net.latest.sent).toEqual([]);
  });
});

describe("unmounting", () => {
  it("closes the socket", () => {
    const net = sockets();
    const { unmount } = render(net);
    act(() => net.latest.open());

    unmount();

    expect(net.latest.closed).toBe(true);
  });

  it("does not reconnect afterwards", () => {
    // A timer that outlives the component reopens a socket nothing is listening to, once per
    // navigation.
    vi.useFakeTimers();
    const net = sockets();
    const { unmount } = render(net);

    act(() => net.latest.drop());
    unmount();
    act(() => void vi.advanceTimersByTime(BACKOFF.maxMs * 3));

    expect(net.opened).toHaveLength(1);
  });

  it("reconnects to the new session when the session changes", () => {
    const net = sockets();
    const { rerender } = render(net);
    act(() => net.latest.open());

    rerender({ id: OTHER_SESSION });

    expect(net.opened).toHaveLength(2);
    expect(net.opened[0]?.closed).toBe(true);
    expect(new URL(net.latest.url).searchParams.get("sessionId")).toBe(OTHER_SESSION);
    // A new session starts from the beginning of its own transcript.
    expect(net.seqOf(1)).toBe("0");
  });
});

describe("knowing the log has all arrived", () => {
  it("starts out not knowing", () => {
    // Everything above this hook has to be able to tell "no events yet" from "no events" —
    // and until the server says so, it cannot.
    const net = sockets();
    const { result } = render(net);
    act(() => net.latest.open());

    expect(result.current.replayed).toBe(false);
  });

  it("knows once the server says so", () => {
    const net = sockets();
    const { result } = render(net);
    act(() => net.latest.open());

    act(() => net.latest.deliver({ type: "ready" }));

    expect(result.current.replayed).toBe(true);
  });

  it("keeps knowing across a dropped connection", () => {
    // A reconnect resumes from `seq` rather than starting over, so what has already been
    // delivered stays delivered. Forgetting here would put a placeholder over a transcript the
    // client is still holding, every time a laptop lid closed.
    vi.useFakeTimers();
    const net = sockets();
    const { result } = render(net);
    act(() => net.latest.open());
    act(() => net.latest.deliver({ type: "ready" }));

    act(() => net.latest.drop());

    expect(result.current.replayed).toBe(true);
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    expect(net.opened).toHaveLength(2);
    expect(result.current.replayed).toBe(true);

    act(() => net.latest.open());
    expect(result.current.replayed).toBe(true);
    act(() => net.latest.deliver({ type: "ready" }));
    expect(result.current.replayed).toBe(true);
  });

  it("never says a new session was replayed on the strength of the last one", () => {
    // The reset runs in an effect, so the first render with the new session comes before it. A
    // reader that took that render's `replayed` as "this session's log is in" would read the last
    // session's log as the new one's history.
    const net = sockets();
    const seen: { id: string | undefined; replayed: boolean }[] = [];
    const { rerender } = renderHook(
      ({ id }: { id: string | undefined }) => {
        const stream = useEventStream({
          sessionId: id,
          baseUrl: URL_BASE,
          createSocket: net.createSocket,
        });
        seen.push({ id, replayed: stream.replayed });
        return stream;
      },
      { initialProps: { id: SESSION as string | undefined } },
    );
    act(() => net.latest.open());
    act(() => net.latest.deliver({ type: "ready" }));
    expect(seen.at(-1)).toEqual({ id: SESSION, replayed: true });

    const next = "8f7e6d5c-4b3a-4291-8776-5544332211ff";
    rerender({ id: next });

    expect(seen.filter((render) => render.id === next && render.replayed)).toEqual([]);
  });

  it("forgets it when the session changes", () => {
    // A different session is a different transcript, and its log has not been delivered at all.
    const net = sockets();
    const { result, rerender } = renderWith(net, SESSION);
    act(() => net.latest.open());
    act(() => net.latest.deliver({ type: "event", event: event(1, "previous session") }));
    act(() => net.latest.deliver({ type: "ready" }));

    rerender({ id: "8f7e6d5c-4b3a-4291-8776-5544332211ff" });

    expect(result.current.replayed).toBe(false);
    expect(result.current.events).toEqual([]);
    expect(result.current.lastSeq).toBe(0);
    expect(net.seqOf(1)).toBe("0");
    act(() => net.latest.open());
    expect(result.current.replayed).toBe(false);
    act(() => net.latest.deliver({ type: "ready" }));
    expect(result.current.replayed).toBe(true);
  });
});

it("retains opted-in repair ownership while advancing the replay cursor", () => {
  const net = sockets();
  const { result } = render(net);
  const repair: NapEvent = {
    type: "user.message",
    sessionId: SESSION,
    turnId: TURN,
    seq: 1,
    createdAt: "2026-10-19T00:00:00.000Z",
    payload: { text: "Repair", repair: { requestId: TURN, jobId: OTHER_SESSION } },
  };
  act(() => {
    net.latest.open();
    net.latest.deliver({ type: "event", event: repair });
    net.latest.deliver({ type: "ready" });
  });
  expect(result.current.events).toEqual([repair]);
  expect(result.current.lastSeq).toBe(1);
});

describe("connecting with a ticket", () => {
  /*
   * In production the page reaches the API through its own origin, so the session cookie is
   * first-party there — and the socket goes to the API's own host, where that cookie is never
   * sent. Each connection therefore asks for a one-minute ticket first and carries it in the URL.
   */
  function renderTicketed(
    net: ReturnType<typeof sockets>,
    fetchTicket: () => Promise<string | undefined>,
  ) {
    return renderHook(() =>
      useEventStream({
        sessionId: SESSION,
        baseUrl: URL_BASE,
        createSocket: net.createSocket,
        fetchTicket,
      }),
    );
  }

  it("carries the ticket it was given", async () => {
    const net = sockets();
    renderTicketed(net, async () => "ticket-1");

    await vi.waitFor(() => expect(net.opened).toHaveLength(1));
    expect(new URL(net.latest.url).searchParams.get("ticket")).toBe("ticket-1");
  });

  it("asks for a fresh one on every reconnect, since the old one may have expired", async () => {
    const net = sockets();
    const fetchTicket = vi.fn<() => Promise<string | undefined>>();
    fetchTicket.mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    renderTicketed(net, fetchTicket);

    await vi.waitFor(() => expect(net.opened).toHaveLength(1));
    act(() => net.latest.drop());
    await vi.waitFor(() => expect(net.opened).toHaveLength(2), { timeout: BACKOFF.initialMs * 4 });

    expect(new URL(net.latest.url).searchParams.get("ticket")).toBe("second");
  });

  it("still connects when no ticket could be had, and lets the server say no", async () => {
    // Retrying on a closed socket is already how this hook recovers; a ticket that failed is
    // one more reason for a socket to close, not a new state to get stuck in.
    const net = sockets();
    renderTicketed(net, async () => {
      throw new TypeError("Failed to fetch");
    });

    await vi.waitFor(() => expect(net.opened).toHaveLength(1));
    expect(new URL(net.latest.url).searchParams.has("ticket")).toBe(false);
  });

  it("says nothing on a dropped socket while the next ticket is still being asked for", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const net = sockets();
    let release: (ticket: string) => void = () => {};
    const fetchTicket = vi.fn<() => Promise<string | undefined>>();
    fetchTicket
      .mockResolvedValueOnce("first")
      .mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    renderTicketed(net, fetchTicket);

    await vi.waitFor(() => expect(net.opened).toHaveLength(1));
    const dropped = net.latest;
    act(() => dropped.open());
    act(() => dropped.drop());
    await vi.waitFor(() => expect(fetchTicket).toHaveBeenCalledTimes(2), {
      timeout: BACKOFF.initialMs * 4,
    });

    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(dropped.frames).toEqual([{ type: "viewing" }]);
    expect(net.opened).toHaveLength(1);

    release("second");
    await vi.waitFor(() => expect(net.opened).toHaveLength(2));
    act(() => net.latest.open());
    expect(net.latest.frames).toEqual([{ type: "viewing" }]);
  });

  it("opens nothing if the component went away while it was asking", async () => {
    const net = sockets();
    let release: (ticket: string) => void = () => {};
    const { unmount } = renderTicketed(
      net,
      () => new Promise<string>((resolve) => (release = resolve)),
    );

    unmount();
    release("late");
    // Long enough for the ticket's promise chain to have settled and acted, if it were going to.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(net.opened).toHaveLength(0);
  });
});

describe("committing the log in batches", () => {
  /*
   * The server sends one frame per stored event, and replay is every stored event. Committing
   * each one re-ran every derivation of the whole log, so opening a session of N events cost
   * N² work before the first useful paint. These count renders, because a render is the unit
   * that every derivation above this hook pays for.
   */
  function counted(net: ReturnType<typeof sockets>, sessionId: string = SESSION) {
    const renders = { count: 0 };
    const hook = renderHook(
      ({ id }: { id: string }) => {
        renders.count += 1;
        return useEventStream({ sessionId: id, baseUrl: URL_BASE, createSocket: net.createSocket });
      },
      { initialProps: { id: sessionId } },
    );
    return { ...hook, renders };
  }

  const many = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => event(from + i, `event ${from + i}`));

  it.each([10, 500])(
    "commits a replay of %i events once, when the server says it is complete",
    (size) => {
      const net = sockets();
      const { result, renders } = counted(net);
      act(() => net.latest.open());
      const before = renders.count;

      // One `act` per frame, as a browser dispatches one task per message: inside a single
      // `act` React would batch them all anyway, and the count would prove nothing.
      for (const e of many(1, size)) act(() => net.latest.deliver({ type: "event", event: e }));
      // Nothing is drawn from a log that is still arriving.
      expect(renders.count).toBe(before);
      expect(result.current.events).toEqual([]);

      act(() => net.latest.deliver({ type: "ready" }));

      expect(renders.count).toBe(before + 1);
      expect(result.current.events.map((e) => e.seq)).toEqual(many(1, size).map((e) => e.seq));
      expect(result.current.lastSeq).toBe(size);
      expect(result.current.replayed).toBe(true);
    },
  );

  it("batches live events, and still delivers every one in order", () => {
    vi.useFakeTimers();
    const net = sockets();
    const { result, renders } = counted(net);
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ready" });
    });
    const before = renders.count;

    for (const e of many(1, 20)) act(() => net.latest.deliver({ type: "event", event: e }));
    expect(renders.count).toBe(before);
    act(() => void vi.advanceTimersByTime(LIVE_BATCH_MS));
    expect(renders.count).toBe(before + 1);

    for (const e of many(21, 25)) act(() => net.latest.deliver({ type: "event", event: e }));
    act(() => void vi.advanceTimersByTime(LIVE_BATCH_MS));

    expect(renders.count).toBe(before + 2);
    expect(result.current.events.map((e) => e.seq)).toEqual(many(1, 25).map((e) => e.seq));
    expect(result.current.lastSeq).toBe(25);
  });

  it("neither drops nor doubles events when the connection drops mid-replay", () => {
    vi.useFakeTimers();
    const net = sockets();
    const { result } = counted(net);
    act(() => {
      net.latest.open();
      for (const e of many(1, 3)) net.latest.deliver({ type: "event", event: e });
      net.latest.drop();
    });
    // Resumes after what it received, not after what it had drawn.
    act(() => void vi.advanceTimersByTime(BACKOFF.initialMs));
    expect(net.seqOf(1)).toBe("3");

    act(() => {
      net.latest.open();
      // A replay overlapping by one, then the rest of it.
      for (const e of many(3, 6)) net.latest.deliver({ type: "event", event: e });
      net.latest.deliver({ type: "ready" });
    });

    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.current.replayed).toBe(true);
  });

  it("leaves nothing from the previous session behind, buffered or scheduled", () => {
    vi.useFakeTimers();
    const net = sockets();
    const { result, rerender } = counted(net);
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ready" });
      // One live event waiting on its batch, and a replay that never finished on a socket
      // the switch is about to close.
      net.latest.deliver({ type: "event", event: event(1, "previous, live") });
    });
    const previous = net.latest;

    rerender({ id: OTHER_SESSION });
    act(() => {
      previous.deliver({ type: "event", event: event(2, "previous, late") });
      previous.deliver({ type: "ready" });
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "next", OTHER_SESSION) });
      net.latest.deliver({ type: "ready" });
    });
    act(() => void vi.advanceTimersByTime(LIVE_BATCH_MS * 4));

    expect(result.current.events.map((e) => e.payload)).toEqual([{ text: "next" }]);
    expect(result.current.lastSeq).toBe(1);
  });
});

describe("coming back to a project this tab has seen", () => {
  const KEY = { ownerId: "owner", projectId: "3e0fbc41-6f5d-4a8e-ab9c-4d5e6f708192" };

  function renderProject(net: ReturnType<typeof sockets>, sessionId: string | undefined) {
    return renderHook(
      ({ id }: { id: string | undefined }) =>
        useEventStream({
          sessionId: id,
          remember: KEY,
          baseUrl: URL_BASE,
          createSocket: net.createSocket,
        }),
      { initialProps: { id: sessionId } },
    );
  }

  /** A first visit that saw the log up to `seq` 2, then left. */
  function visitOnce() {
    const net = sockets();
    const first = renderProject(net, SESSION);
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "event", event: event(2, "two") });
      net.latest.deliver({ type: "ready" });
    });
    first.unmount();
  }

  afterEach(forgetAllLogs);

  it("draws the last log it saw before the server has answered, and before the session is known", () => {
    visitOnce();
    const net = sockets();
    const { result, rerender } = renderProject(net, undefined);

    expect(result.current.remembered?.map((e) => e.seq)).toEqual([1, 2]);
    expect(net.opened).toHaveLength(0);

    rerender({ id: SESSION });
    expect(result.current.remembered?.map((e) => e.seq)).toEqual([1, 2]);
  });

  it("resumes the stream after the last seq it saw, not from the start", () => {
    visitOnce();
    const net = sockets();
    renderProject(net, SESSION);

    expect(net.seqOf(0)).toBe("2");
  });

  it("hands nothing remembered to the log's readers until the server's replay is in", () => {
    // Everything that reads `events` and `replayed` — the sidebar's announcement, the phase, the
    // file listing, the preview's handshake — must see a revisit exactly as it sees a first visit:
    // nothing, then the whole log at once with `replayed`. Only the transcript draws `remembered`.
    visitOnce();
    const net = sockets();
    const { result } = renderProject(net, SESSION);

    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(3, "three") });
    });
    expect(result.current.events).toEqual([]);
    expect(result.current.replayed).toBe(false);

    act(() => net.latest.deliver({ type: "ready" }));

    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(result.current.lastSeq).toBe(3);
    expect(result.current.replayed).toBe(true);
    expect(result.current.remembered).toBeUndefined();
  });

  it("keeps what arrives live for the next visit", () => {
    vi.useFakeTimers();
    visitOnce();
    const net = sockets();
    const second = renderProject(net, SESSION);
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ready" });
      net.latest.deliver({ type: "event", event: event(3, "three") });
    });
    act(() => void vi.advanceTimersByTime(LIVE_BATCH_MS));
    second.unmount();

    expect(recallLog(KEY)?.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("starts from nothing when the project's session is not the one the log was kept for", () => {
    visitOnce();
    const net = sockets();
    const { result } = renderProject(net, OTHER_SESSION);

    expect(result.current.remembered).toBeUndefined();
    expect(net.seqOf(0)).toBe("0");
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "other", OTHER_SESSION) });
      net.latest.deliver({ type: "ready" });
    });
    expect(result.current.events.map((e) => e.payload)).toEqual([{ text: "other" }]);
  });

  it("stops drawing and keeping when the key is taken away, without reconnecting", () => {
    // What the shell does once the server says the project is gone: the socket, if any, is not
    // this decision's to touch.
    vi.useFakeTimers();
    visitOnce();
    const net = sockets();
    const { result, rerender } = renderHook(
      ({ keep }: { keep: boolean }) =>
        useEventStream({
          sessionId: SESSION,
          remember: keep ? KEY : undefined,
          baseUrl: URL_BASE,
          createSocket: net.createSocket,
        }),
      { initialProps: { keep: true } },
    );
    expect(result.current.remembered).toBeDefined();

    rerender({ keep: false });
    expect(result.current.remembered).toBeUndefined();
    expect(net.opened).toHaveLength(1);

    forgetAllLogs();
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "ready" });
      net.latest.deliver({ type: "event", event: event(3, "three") });
    });
    act(() => void vi.advanceTimersByTime(LIVE_BATCH_MS));
    expect(recallLog(KEY)).toBeUndefined();
  });

  it("keeps nothing for a stream that names no project", () => {
    const net = sockets();
    const first = render(net);
    act(() => {
      net.latest.open();
      net.latest.deliver({ type: "event", event: event(1, "one") });
      net.latest.deliver({ type: "ready" });
    });
    first.unmount();

    expect(recallLog(KEY)).toBeUndefined();
  });
});
