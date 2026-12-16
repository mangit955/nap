import { InMemoryEventBus } from "@nap/db/testing/in-memory-event-bus";
import { InMemoryEventStore } from "@nap/db/testing/in-memory-event-store";
import { CompactionResultSchema } from "@nap/shared/compaction";
import type { NapEvent } from "@nap/shared/events";
import { MediaAttachmentsSchema } from "@nap/shared/media";
import type { EventBus, EventHandler, Unsubscribe } from "@nap/shared/ports/event-bus";
import type {
  AppendOptions,
  EventStore,
  PendingEvent,
  StoredEvent,
} from "@nap/shared/ports/event-store";
import { type ServerFrame, ServerFrameSchema, WS_CLOSE } from "@nap/shared/ws-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { openEventStream } from "./event-stream.ts";

/**
 * The whole streaming layer's correctness lives in this file, and none of it needs a socket:
 * replay, the seam between replay and live tail, the heartbeat and frame validation are all
 * properties of the connection object. What a real WebSocket adds — the upgrade, Bun's
 * dispatch — needs Bun's listener, which Vitest under Node does not have; `bun run verify-nap:up`
 * drives it through the real web app.
 */

const SESSION = "0b7f8f1e-3c2a-4d5b-9e6f-1a2b3c4d5e6f";
const OTHER_SESSION = "1c8f9f2e-4d3b-4e6c-8f7a-2b3c4d5e6f70";
const TURN = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

const HEARTBEAT = { intervalMs: 1000, timeoutMs: 2500 };

class FakeSocket {
  readonly sent: string[] = [];
  closed: { code: number | undefined; reason: string | undefined } | undefined;

  readonly send = (data: string): void => {
    if (this.closed !== undefined) throw new Error("sent a frame after the socket closed");
    this.sent.push(data);
  };

  readonly close = (code?: number, reason?: string): void => {
    this.closed = { code, reason };
  };

  /** Every frame, parsed — so a malformed one fails the test that produced it. */
  get frames(): ServerFrame[] {
    return this.sent.map((raw) => ServerFrameSchema.parse(JSON.parse(raw)));
  }

  get events(): NapEvent[] {
    return this.frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
  }

  get seqs(): number[] {
    return this.events.map((event) => event.seq);
  }

  frameTypes(): ServerFrame["type"][] {
    return this.frames.map((frame) => frame.type);
  }

  /**
   * Forgets everything sent so far.
   *
   * For the tests whose subject is what happens *after* the connection has opened: every
   * connection now ends its replay with a `ready` frame, and "nothing was sent" in those tests
   * has always meant "nothing was sent from here on".
   */
  clear(): void {
    this.sent.length = 0;
  }
}

function message(sessionId: string, text: string): PendingEvent {
  return {
    type: "agent.message",
    sessionId,
    turnId: TURN,
    createdAt: "2026-08-09T12:00:00.000Z",
    payload: { text },
  };
}

/** Appends to the store and publishes on the bus — the order the runtime uses. */
async function emit(
  store: EventStore,
  bus: InMemoryEventBus,
  sessionId: string,
  text: string,
): Promise<StoredEvent> {
  const stored = await store.append(message(sessionId, text));
  bus.publish(stored);
  return stored;
}

async function seed(store: EventStore, sessionId: string, count: number): Promise<void> {
  for (let i = 1; i <= count; i++) await store.append(message(sessionId, `event ${i}`));
}

/**
 * A store that takes its snapshot immediately but does not hand it over until the test says
 * so — a slow query, in other words.
 *
 * The snapshot has to be taken *first*. A gate in front of the read would let events emitted
 * while it is held show up in the result, which is precisely the case that needs to be
 * excluded: what makes the ordering bug real is an event that the history query cannot
 * contain and the subscription is not yet open for.
 */
class SlowStore implements EventStore {
  #release: (() => void) | undefined;
  readonly #gate: Promise<void>;

  constructor(private readonly inner: EventStore) {
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
  }

  append(event: PendingEvent, options?: AppendOptions): Promise<StoredEvent> {
    return this.inner.append(event, options);
  }

  async readFrom(sessionId: string, afterSeq: number): Promise<StoredEvent[]> {
    const snapshot = await this.inner.readFrom(sessionId, afterSeq);
    await this.#gate;
    return snapshot;
  }

  release(): void {
    this.#release?.();
  }
}

/**
 * Counts live subscriptions, because "nothing was sent after close" does not prove the
 * subscription went away — a connection that merely ignores what it receives looks identical
 * from the socket's side, and leaks one subscriber per reconnect.
 */
class CountingBus implements EventBus {
  readonly #inner = new InMemoryEventBus();
  subscriptions = 0;

  publish(event: StoredEvent): void {
    this.#inner.publish(event);
  }

  subscribe(sessionId: string, handler: EventHandler): Unsubscribe {
    const unsubscribe = this.#inner.subscribe(sessionId, handler);
    this.subscriptions += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.subscriptions -= 1;
      }
      unsubscribe();
    };
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("replay then tail", () => {
  it("replays exactly what follows the requested seq, then streams live", async () => {
    // The correctness heart of the streaming layer (docs/PLAN.md §4): a client that has
    // already seen five events must receive the other five and then the live tail, with no
    // duplicate and no gap.
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(store, SESSION, 10);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 5, socket });
    await stream.ready;

    expect(socket.seqs).toEqual([6, 7, 8, 9, 10]);

    await emit(store, bus, SESSION, "live");

    expect(socket.seqs).toEqual([6, 7, 8, 9, 10, 11]);
    // `ready` sits exactly on the seam: everything the log held, then the announcement, then
    // the live tail. A client that trusted it earlier would call a half-delivered log complete.
    expect(socket.frameTypes()).toEqual([...Array(5).fill("event"), "ready", "event"]);
  });

  it("replays everything from seq 0", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(store, SESSION, 3);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;

    expect(socket.seqs).toEqual([1, 2, 3]);
  });

  it("sends nothing when the client is already ahead, and still tails", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(store, SESSION, 3);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 99, socket });
    await stream.ready;
    // Nothing to replay — but a client that is already up to date still has to be told so, or
    // it waits for a log that has already been fully delivered.
    expect(socket.frameTypes()).toEqual(["ready"]);

    await emit(store, bus, SESSION, "live");
    expect(socket.seqs).toEqual([4]);
  });

  it("delivers nothing from another session", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(store, OTHER_SESSION, 2);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;

    await emit(store, bus, OTHER_SESSION, "not yours");

    expect(socket.events).toEqual([]);
  });
});

describe("saying the log has been delivered", () => {
  it("announces it even when there is nothing to replay", async () => {
    // The case the whole frame exists for: without it, a project nobody has typed into and one
    // whose conversation is still arriving look identical to a client, and it has to guess
    // which of two opposite things to draw.
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;

    expect(socket.frameTypes()).toEqual(["ready"]);
  });

  it("announces it after the events that arrived mid-connect, not before them", async () => {
    // The buffered remainder is part of "everything up to now". Announcing before the flush
    // would tell a client the log was complete while two of its events were still in a queue.
    const inner = new InMemoryEventStore();
    const store = new SlowStore(inner);
    const bus = new InMemoryEventBus();
    await seed(inner, SESSION, 1);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await emit(inner, bus, SESSION, "mid-connect");
    store.release();
    await stream.ready;

    expect(socket.frameTypes()).toEqual(["event", "event", "ready"]);
  });

  it("says it once, however long the connection lives", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;

    await emit(store, bus, SESSION, "live");
    await emit(store, bus, SESSION, "live again");

    expect(socket.frameTypes().filter((type) => type === "ready")).toHaveLength(1);
  });
});

describe("connecting during an active turn", () => {
  it("delivers the in-flight remainder exactly once", async () => {
    // Events published between "read the history" and "start listening" are lost unless the
    // subscription is opened first and what arrives is buffered until the replay is out.
    // This is the test that fails if those two are the other way round.
    const inner = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(inner, SESSION, 10);
    const store = new SlowStore(inner);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 5, socket });

    // The turn keeps going while the client's history query is still in flight.
    await emit(store, bus, SESSION, "mid-turn a");
    await emit(store, bus, SESSION, "mid-turn b");

    store.release();
    await stream.ready;

    expect(socket.seqs).toEqual([6, 7, 8, 9, 10, 11, 12]);

    await emit(store, bus, SESSION, "after");
    expect(socket.seqs).toEqual([6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it("does not resend an event that the replay already covered", async () => {
    const inner = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(inner, SESSION, 2);
    const store = new SlowStore(inner);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });

    // Republished — a duplicate on the bus must not become a duplicate in the transcript.
    const [first] = await inner.readFrom(SESSION, 0);
    bus.publish(first!);

    store.release();
    await stream.ready;

    expect(socket.seqs).toEqual([1, 2]);
  });
});

describe("heartbeat", () => {
  it("pings on the interval", async () => {
    vi.useFakeTimers();
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      heartbeat: HEARTBEAT,
    });
    await stream.ready;
    socket.clear();

    vi.advanceTimersByTime(HEARTBEAT.intervalMs * 2);

    expect(socket.frameTypes()).toEqual(["ping", "ping"]);
    expect(socket.closed).toBeUndefined();
  });

  it("closes a connection that has gone silent past the timeout", async () => {
    vi.useFakeTimers();
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      heartbeat: HEARTBEAT,
    });
    await stream.ready;

    vi.advanceTimersByTime(HEARTBEAT.timeoutMs + HEARTBEAT.intervalMs);

    expect(socket.closed?.code).toBe(WS_CLOSE.heartbeatTimeout);
  });

  it("stays open for a client that answers", async () => {
    vi.useFakeTimers();
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      heartbeat: HEARTBEAT,
    });
    await stream.ready;

    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(HEARTBEAT.intervalMs);
      stream.onMessage('{"type":"pong"}');
    }

    expect(socket.closed).toBeUndefined();
  });

  it("stops pinging once the socket is closed", async () => {
    vi.useFakeTimers();
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      heartbeat: HEARTBEAT,
    });
    await stream.ready;
    socket.clear();
    stream.onClose();

    // A timer surviving its connection is one leak per reconnect, and `send` on a closed
    // socket throws in the fake for exactly this reason.
    expect(() => vi.advanceTimersByTime(HEARTBEAT.intervalMs * 5)).not.toThrow();
    expect(socket.sent).toEqual([]);
  });
});

describe("frames from the client", () => {
  it("answers a malformed frame with an error and keeps streaming", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;
    socket.clear();

    stream.onMessage("not json");
    stream.onMessage('{"type":"subscribe","sessionId":"x"}');
    stream.onMessage(new ArrayBuffer(2));

    expect(socket.frameTypes()).toEqual(["error", "error", "error"]);
    expect(socket.closed).toBeUndefined();

    // Still a working connection: a client bug must not cost someone their transcript.
    await emit(store, bus, SESSION, "still here");
    expect(socket.seqs).toEqual([1]);
  });

  it("says nothing back to a valid frame", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;
    socket.clear();

    stream.onMessage('{"type":"pong"}');

    expect(socket.sent).toEqual([]);
  });

  it("hands a viewing signal to whoever records it, and says nothing back", async () => {
    // The socket already proved who is on the other end; this only says they are looking.
    const viewed = vi.fn();
    const socket = new FakeSocket();
    const stream = openEventStream({
      store: new InMemoryEventStore(),
      bus: new InMemoryEventBus(),
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      onViewing: viewed,
    });
    await stream.ready;
    socket.clear();

    stream.onMessage('{"type":"viewing"}');

    expect(viewed).toHaveBeenCalledOnce();
    expect(socket.sent).toEqual([]);
  });

  it("does not take a pong for a viewer", async () => {
    // A hidden tab still answers the heartbeat, which is exactly why the socket being open
    // cannot be what keeps a sandbox warm.
    const viewed = vi.fn();
    const stream = openEventStream({
      store: new InMemoryEventStore(),
      bus: new InMemoryEventBus(),
      sessionId: SESSION,
      afterSeq: 0,
      socket: new FakeSocket(),
      onViewing: viewed,
    });
    await stream.ready;

    stream.onMessage('{"type":"pong"}');

    expect(viewed).not.toHaveBeenCalled();
  });
});

describe("close", () => {
  it("unsubscribes, so a later event reaches nothing", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;
    socket.clear();
    stream.onClose();

    // One leaked subscriber per reconnect, and the fake throws on send-after-close, so a
    // missing unsubscribe fails loudly here rather than growing quietly in production.
    await emit(store, bus, SESSION, "after close");

    expect(socket.sent).toEqual([]);
  });

  it("releases the subscription rather than only ignoring what arrives", async () => {
    const store = new InMemoryEventStore();
    const bus = new CountingBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;
    expect(bus.subscriptions).toBe(1);

    stream.onClose();

    // The connection is gone; a subscriber that outlives it is a leak per reconnect, and one
    // that merely drops what it receives is indistinguishable from the socket's side.
    expect(bus.subscriptions).toBe(0);
  });

  it("stops the heartbeat as well, so nothing survives the connection", async () => {
    vi.useFakeTimers();
    const store = new InMemoryEventStore();
    const bus = new CountingBus();
    const socket = new FakeSocket();

    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      heartbeat: HEARTBEAT,
    });
    await stream.ready;
    expect(vi.getTimerCount()).toBe(1);
    socket.clear();

    stream.onClose();

    // The interval is gone, not merely inert: a timer that only checks a flag still fires
    // for every dead connection, and keeps the process from settling.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HEARTBEAT.timeoutMs * 3);
    expect(socket.sent).toEqual([]);
    expect(bus.subscriptions).toBe(0);
  });

  it("is safe to call twice", async () => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    await stream.ready;

    stream.onClose();
    expect(() => stream.onClose()).not.toThrow();
  });

  it("sends nothing that was replaying when the socket went away", async () => {
    const inner = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    await seed(inner, SESSION, 3);
    const store = new SlowStore(inner);
    const socket = new FakeSocket();

    const stream = openEventStream({ store, bus, sessionId: SESSION, afterSeq: 0, socket });
    stream.onClose();
    store.release();
    await stream.ready;

    expect(socket.sent).toEqual([]);
  });
});

// user.message frame from c0b27dd5, before repair ownership. The media schema is unchanged.
const OldPromptFrame = z.strictObject({
  type: z.literal("event"),
  event: z.strictObject({
    type: z.literal("user.message"),
    sessionId: z.uuid(),
    turnId: z.uuid(),
    seq: z.int().nonnegative(),
    createdAt: z.iso.datetime(),
    payload: z.strictObject({ text: z.string(), attachments: MediaAttachmentsSchema.optional() }),
  }),
});

it.each([false, true])(
  "delivers replay, buffered, live and reconnect repair prompts with metadata=%s",
  async (repairOwnership) => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const prompt: PendingEvent = {
      sessionId: SESSION,
      turnId: TURN,
      createdAt: "2026-10-19T00:00:00.000Z",
      type: "user.message",
      payload: {
        text: "Repair this",
        attachments: [
          {
            kind: "image",
            name: "layout.jpg",
            frames: [{ data: "AAAA", mediaType: "image/jpeg", timestamp: 0 }],
          },
        ],
        repair: { requestId: TURN, jobId: OTHER_SESSION },
      },
    };
    const first = await store.append(prompt);
    const captured = new FakeSocket();
    let release: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = openEventStream({
      store: {
        append: store.append.bind(store),
        readFrom: async (sessionId, cursor) => {
          const history = await store.readFrom(sessionId, cursor);
          await paused;
          return history;
        },
      },
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket: captured,
      ...(repairOwnership ? { repairOwnership: true } : {}),
    });
    try {
      const second = await store.append(prompt);
      bus.publish(second);
      release();
      await stream.ready;
      const third = await store.append(prompt);
      bus.publish(third);
      expect(captured.seqs).toEqual([first.seq, second.seq, third.seq]);
      expect(
        captured.events.map((event) =>
          event.type === "user.message" ? event.payload.text : undefined,
        ),
      ).toEqual(["Repair this", "Repair this", "Repair this"]);
      expect(
        captured.events.every(
          (event) =>
            event.type === "user.message" && event.payload.attachments?.[0]?.name === "layout.jpg",
        ),
      ).toBe(true);
      for (const raw of captured.sent.filter((raw) => JSON.parse(raw).type === "event")) {
        expect(OldPromptFrame.safeParse(JSON.parse(raw)).success).toBe(!repairOwnership);
      }
      expect(
        captured.events.map((event) =>
          event.type === "user.message" ? event.payload.repair : undefined,
        ),
      ).toEqual(
        Array(3).fill(repairOwnership ? { requestId: TURN, jobId: OTHER_SESSION } : undefined),
      );
      const durable = await store.readFrom(SESSION, 0);
      expect(
        durable.every(
          (event) => event.type === "user.message" && event.payload.repair !== undefined,
        ),
      ).toBe(true);
      stream.onClose();
      const fourth = await store.append(prompt);
      const reconnected = new FakeSocket();
      const next = openEventStream({
        store,
        bus,
        sessionId: SESSION,
        afterSeq: third.seq,
        socket: reconnected,
        ...(repairOwnership ? { repairOwnership: true } : {}),
      });
      try {
        await next.ready;
        expect(reconnected.seqs).toEqual([fourth.seq]);
        expect(OldPromptFrame.safeParse(JSON.parse(reconnected.sent[0]!)).success).toBe(
          !repairOwnership,
        );
      } finally {
        next.onClose();
      }
    } finally {
      release();
      stream.onClose();
    }
  },
);

// Usage as every reader before the cache split parsed it (ab471932): exactly these two keys.
const OldUsage = z.strictObject({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
});
const oldEvent = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.strictObject({
    type: z.literal(type),
    sessionId: z.uuid(),
    turnId: z.uuid(),
    seq: z.int().nonnegative(),
    createdAt: z.iso.datetime(),
    payload,
  });
// The usage-bearing events as an open tab that did not ask for the split parses them.
const OldUsageFrame = z.strictObject({
  type: z.literal("event"),
  event: z.discriminatedUnion("type", [
    oldEvent(
      "turn.completed",
      z.strictObject({
        usageIncomplete: z.literal(true).optional(),
        usage: OldUsage,
        durationMs: z.int().nonnegative(),
        commitSha: z.string().min(1).nullable(),
        awaiting: z.literal("plan_approval").optional(),
      }),
    ),
    oldEvent(
      "subagent.completed",
      z.strictObject({
        subagentId: z.string().min(1),
        outcome: z.enum(["completed", "failed", "cancelled"]),
        summary: z.string(),
        toolCalls: z.int().nonnegative(),
        usage: OldUsage,
      }),
    ),
    oldEvent(
      "compaction.completed",
      z.strictObject({
        id: z.uuid(),
        result: CompactionResultSchema,
        usage: OldUsage.nullable(),
        beforeTokens: z.int().nonnegative().nullable(),
        afterTokens: z.int().nonnegative().nullable(),
      }),
    ),
    oldEvent(
      "compaction.failed",
      z.strictObject({
        id: z.uuid(),
        message: z.string(),
        cancelled: z.boolean(),
        usage: OldUsage.nullable(),
      }),
    ),
    oldEvent(
      "project.renamed",
      z.strictObject({
        name: z.string().min(1),
        source: z.enum(["seed", "model", "user"]),
        model: z.string().min(1),
        usage: OldUsage,
      }),
    ),
  ]),
});

describe("the usage cache split", () => {
  const CACHED = {
    inputTokens: 3_210,
    outputTokens: 5,
    cacheWriteTokens: 200,
    cacheReadTokens: 3_000,
  };
  const COMPACTION = "5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f";
  const at = { sessionId: SESSION, turnId: TURN, createdAt: "2026-11-09T00:00:00.000Z" };
  const usageEvents: PendingEvent[] = [
    {
      ...at,
      type: "subagent.completed",
      payload: {
        subagentId: "h1",
        outcome: "completed",
        summary: "s",
        toolCalls: 1,
        usage: CACHED,
      },
    },
    {
      ...at,
      type: "compaction.completed",
      payload: {
        id: COMPACTION,
        result: { kind: "native", provider: "claude", sessionId: "native", coveredThrough: 2 },
        usage: CACHED,
        beforeTokens: null,
        afterTokens: null,
      },
    },
    {
      ...at,
      type: "compaction.failed",
      payload: { id: COMPACTION, message: "no", cancelled: false, usage: CACHED },
    },
    {
      ...at,
      type: "turn.completed",
      payload: { usage: CACHED, durationMs: 9, commitSha: null },
    },
    {
      ...at,
      type: "project.renamed",
      payload: {
        name: "Dark mode toggle",
        source: "model",
        model: "openai/gpt-5-mini",
        usage: CACHED,
      },
    },
  ];
  const repairPrompt: PendingEvent = {
    ...at,
    type: "user.message",
    payload: { text: "Repair this", repair: { requestId: TURN, jobId: OTHER_SESSION } },
  };

  const usageOf = (event: NapEvent) => ("usage" in event.payload ? event.payload.usage : undefined);

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "over replay, buffered, live and reconnect, usageCacheSplit=%s repairOwnership=%s",
    async (usageCacheSplit, repairOwnership) => {
      const store = new InMemoryEventStore();
      const bus = new InMemoryEventBus();
      const flags = {
        ...(usageCacheSplit ? { usageCacheSplit: true } : {}),
        ...(repairOwnership ? { repairOwnership: true } : {}),
      };
      // Replayed: in the log before the socket opened.
      for (const event of [repairPrompt, ...usageEvents]) await store.append(event);
      const socket = new FakeSocket();
      let release: () => void = () => {};
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stream = openEventStream({
        store: {
          append: store.append.bind(store),
          readFrom: async (sessionId, cursor) => {
            const history = await store.readFrom(sessionId, cursor);
            await paused;
            return history;
          },
        },
        bus,
        sessionId: SESSION,
        afterSeq: 0,
        socket,
        ...flags,
      });
      let last = 0;
      try {
        // Buffered: published while the history read was in flight.
        for (const event of usageEvents) bus.publish(await store.append(event));
        release();
        await stream.ready;
        // Live.
        for (const event of usageEvents) bus.publish(await store.append(event));
        last = socket.seqs.at(-1) ?? 0;
      } finally {
        release();
        stream.onClose();
      }
      // Reconnected after more was written.
      for (const event of usageEvents) await store.append(event);
      const reconnected = new FakeSocket();
      const next = openEventStream({
        store,
        bus,
        sessionId: SESSION,
        afterSeq: last,
        socket: reconnected,
        ...flags,
      });
      await next.ready;
      next.onClose();

      for (const delivered of [socket, reconnected]) {
        const usages = delivered.events.filter((event) => event.type !== "user.message");
        expect(usages.length).toBeGreaterThanOrEqual(usageEvents.length);
        for (const event of usages) {
          expect(usageOf(event)).toStrictEqual(
            usageCacheSplit
              ? CACHED
              : { inputTokens: CACHED.inputTokens, outputTokens: CACHED.outputTokens },
          );
        }
        for (const raw of delivered.sent.filter((raw) => {
          const frame = JSON.parse(raw);
          return frame.type === "event" && frame.event.type !== "user.message";
        }))
          expect(OldUsageFrame.safeParse(JSON.parse(raw)).success).toBe(!usageCacheSplit);
      }
      // Every path: each one replayed, buffered and live, then again on reconnect.
      expect(socket.events.filter((event) => event.type !== "user.message")).toHaveLength(
        usageEvents.length * 3,
      );
      expect(reconnected.events).toHaveLength(usageEvents.length);
      // The repair projection is decided by its own flag, whatever this one says.
      const prompt = socket.events.find((event) => event.type === "user.message");
      expect(prompt?.type === "user.message" ? prompt.payload.repair : null).toEqual(
        repairOwnership ? repairPrompt.payload.repair : undefined,
      );
      // The log itself keeps the split; only what a legacy socket is sent loses it.
      const durable = await store.readFrom(SESSION, 0);
      expect(durable.filter((event) => event.type !== "user.message").map(usageOf)).toEqual(
        Array(usageEvents.length * 4).fill(CACHED),
      );
    },
  );

  it("leaves usage without a cache split, and null usage, exactly as stored", async () => {
    const store = new InMemoryEventStore();
    const plain = { inputTokens: 10, outputTokens: 1 };
    await store.append({
      ...at,
      type: "turn.completed",
      payload: { usage: plain, durationMs: 1, commitSha: null },
    });
    await store.append({
      ...at,
      type: "compaction.failed",
      payload: { id: COMPACTION, message: "no", cancelled: true, usage: null },
    });
    const socket = new FakeSocket();
    const stream = openEventStream({
      store,
      bus: new InMemoryEventBus(),
      sessionId: SESSION,
      afterSeq: 0,
      socket,
    });
    await stream.ready;
    stream.onClose();

    expect(socket.events.map(usageOf)).toStrictEqual([plain, null]);
  });
});

// turn.failed frame from before a failure said which budget it hit.
const OldTurnFailedFrame = z.strictObject({
  type: z.literal("event"),
  event: z.strictObject({
    type: z.literal("turn.failed"),
    sessionId: z.uuid(),
    turnId: z.uuid(),
    seq: z.int().nonnegative(),
    createdAt: z.iso.datetime(),
    payload: z.strictObject({ reason: z.string(), message: z.string() }),
  }),
});

it.each([false, true])(
  "sends turn.failed's budget over replay and live only when asked, turnBudget=%s",
  async (turnBudget) => {
    const store = new InMemoryEventStore();
    const bus = new InMemoryEventBus();
    const failed: PendingEvent = {
      sessionId: SESSION,
      turnId: TURN,
      createdAt: "2026-12-08T00:00:00.000Z",
      type: "turn.failed",
      payload: { reason: "budget_exceeded", message: "The context is full.", budget: "context" },
    };
    await store.append(failed);
    const socket = new FakeSocket();
    const stream = openEventStream({
      store,
      bus,
      sessionId: SESSION,
      afterSeq: 0,
      socket,
      ...(turnBudget ? { turnBudget: true } : {}),
    });
    try {
      await stream.ready;
      bus.publish(await store.append(failed));
      const frames = socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "event");
      expect(frames).toHaveLength(2);
      for (const frame of frames) {
        // An old tab drops a frame it cannot parse, and a dropped turn.failed is a turn that
        // never ends on its screen.
        expect(OldTurnFailedFrame.safeParse(frame).success).toBe(!turnBudget);
        expect(frame.event.payload.budget).toBe(turnBudget ? "context" : undefined);
      }
      // What is stored keeps it either way.
      const durable = await store.readFrom(SESSION, 0);
      expect(durable.map((event) => event.type === "turn.failed" && event.payload.budget)).toEqual([
        "context",
        "context",
      ]);
    } finally {
      stream.onClose();
    }
  },
);
