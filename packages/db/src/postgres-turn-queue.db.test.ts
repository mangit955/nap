import { randomUUID } from "node:crypto";
import { MAX_WAITING_STEERS } from "@nap/shared/ports/steer-queue";
import { eq, inArray, sql as sqlOf } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresTurnQueue } from "./postgres-turn-queue.ts";
import { projects, sessions, turnRequests, users } from "./schema.ts";
import { enqueueRequest } from "./testing/enqueue-request.ts";
import { steerQueueContract } from "./testing/steer-queue-contract.ts";
import { testDatabaseUrl } from "./testing/test-database.ts";

/**
 * The queue against a real Postgres, because the thing being tested cannot be observed anywhere
 * else: that a *partial unique index* — not application logic — is what stops two workers running
 * a turn on one session. An in-memory fake can honour that rule by construction and would prove
 * nothing about the rule holding under two processes.
 *
 * Concurrency here is real and the pool is deliberately wide; with one connection every burst
 * below would be serialized by the driver before the index ever saw it, and every test would pass
 * without testing.
 *
 * Ageing a lease is done by **backdating `lease_expires_at`**, which is the same thing from the
 * index's point of view and takes no waiting.
 *
 * **This file owns `turn_requests`** and truncates it between tests, the way the capacity and rate
 * suites own theirs: a claim reads across every session, so a test of it cannot be scoped to its
 * own rows.
 */

/** Postgres's not-null violation, asserted on by code rather than by message text. */
const NOT_NULL_VIOLATION = "23502";

let sql: postgres.Sql;
let db: PostgresJsDatabase;
let queue: PostgresTurnQueue;

beforeAll(() => {
  // A broken SKIP LOCKED must fail and unwind the barriers rather than hang the suite.
  sql = postgres(testDatabaseUrl(), { max: 24, connection: { lock_timeout: 2_000 } });
  db = drizzle(sql);
  queue = new PostgresTurnQueue(db, { claims: null });
});

afterAll(async () => {
  await sql.end();
});

beforeEach(async () => {
  await db.delete(turnRequests);
});

/** A user, a project and a session — the three rows a request's foreign keys need. */
async function seedSession(): Promise<{ sessionId: string; userId: string }> {
  const [user] = await db
    .insert(users)
    .values({ email: `${randomUUID()}@example.com`, name: "Ada" })
    .returning({ id: users.id });
  const userId = user?.id ?? "";

  const [project] = await db
    .insert(projects)
    .values({ userId, name: "Untitled project", slug: randomUUID() })
    .returning({ id: projects.id });

  const [session] = await db
    .insert(sessions)
    .values({ projectId: project?.id ?? "", title: "one" })
    .returning({ id: sessions.id });

  return { sessionId: session?.id ?? "", userId };
}

async function enqueueTurn(
  seed: { sessionId: string; userId: string },
  message = "build me a thing",
) {
  return await enqueueRequest(queue, {
    sessionId: seed.sessionId,
    userId: seed.userId,
    kind: "turn",
    message,
    model: "openai/gpt-5-mini",
    billsToUser: false,
  });
}

async function rowOf(id: string) {
  const [row] = await db.select().from(turnRequests).where(eq(turnRequests.id, id));
  return row;
}

/** Moves a lease's expiry into the past, which is how one is aged without waiting. */
async function expireLease(id: string): Promise<void> {
  await db
    .update(turnRequests)
    .set({ leaseExpiresAt: sqlOf`now() - interval '1 hour'` })
    .where(eq(turnRequests.id, id));
}

it("reads exact request status only for its session and owner across cancellation and settlement", async () => {
  const seed = await seedSession();
  const { id } = await enqueueTurn(seed);
  const lookup = { ...seed, id };
  expect(await queue.getStatus(lookup)).toEqual({ id, state: "queued" });
  expect(await queue.getStatus({ ...lookup, id: randomUUID() })).toBeNull();
  expect(await queue.getStatus({ ...lookup, sessionId: randomUUID() })).toBeNull();
  expect(await queue.getStatus({ ...lookup, userId: randomUUID() })).toBeNull();
  await queue.claim("worker");
  const queued = await enqueueTurn(seed);
  await queue.requestCancel(seed.sessionId);
  expect(await queue.getStatus({ ...seed, id: queued.id })).toEqual({
    id: queued.id,
    state: "failed",
  });
  expect(await queue.getStatus(lookup)).toEqual({ id, state: "leased" });
  const next = await enqueueTurn(seed);
  await queue.settle(id, "worker", "failed");
  expect(await queue.getStatus(lookup)).toEqual({ id, state: "failed" });
  expect(await queue.getStatus({ ...seed, id: next.id })).toEqual({ id: next.id, state: "queued" });
  expect((await queue.claim("worker"))?.id).toBe(next.id);
});

describe("enqueue", () => {
  it("round-trips attachment frames through a database lease", async () => {
    const seed = await seedSession();
    const attachments = [
      {
        kind: "image" as const,
        name: "reference.jpg",
        frames: [{ mediaType: "image/jpeg" as const, data: "/9j/AAAA", timestamp: 0 }],
      },
    ];
    await enqueueRequest(queue, {
      ...seed,
      kind: "turn",
      message: "Use this image",
      model: "anthropic/claude-opus-5",
      billsToUser: true,
      attachments,
    });
    const leased = await queue.claim("media-worker");
    expect(leased?.attachments).toEqual(attachments);
  });

  it("round-trips a prompt's plan intent through a database lease, and leaves an ordinary one without", async () => {
    const seed = await seedSession();
    const plan = { intent: "approve" as const, planTurnId: crypto.randomUUID() };
    await enqueueRequest(queue, {
      ...seed,
      kind: "turn",
      message: "Approved. Build this plan.",
      model: "anthropic/claude-opus-5",
      billsToUser: false,
      plan,
    });
    const leased = await queue.claim("plan-worker");
    expect(leased?.plan).toEqual(plan);
    if (leased) await queue.settle(leased.id, "plan-worker", "done");

    await enqueueTurn(seed);
    const ordinary = await queue.claim("plan-worker");
    expect(ordinary).not.toHaveProperty("plan");
  });

  it("round-trips the app test a Fix it repairs, and leaves an ordinary prompt without one", async () => {
    const seed = await seedSession();
    const fixesTest = crypto.randomUUID();
    await enqueueRequest(queue, {
      ...seed,
      kind: "turn",
      message: "Fix the failures found while testing this app.",
      model: "anthropic/claude-opus-5",
      billsToUser: false,
      fixesTest,
    });
    const leased = await queue.claim("fix-worker");
    expect(leased?.fixesTest).toBe(fixesTest);
    if (leased) await queue.settle(leased.id, "fix-worker", "done");

    await enqueueTurn(seed);
    const ordinary = await queue.claim("fix-worker");
    expect(ordinary).not.toHaveProperty("fixesTest");
  });

  it("writes a queued request under the id it was given", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);

    const row = await rowOf(id);
    expect(row?.id).toBe(id);
    expect(row).toMatchObject({
      sessionId: seed.sessionId,
      userId: seed.userId,
      kind: "turn",
      state: "queued",
      message: "build me a thing",
      cancelRequested: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      startedAt: null,
      finishedAt: null,
    });
  });

  it("refuses a row with no id, because the column has no default to fall back on", async () => {
    // The whole point of dropping the default. The id is the first Turn's turn id and has to be
    // allocated before the insert, so that the identity of the work is durable ahead of any
    // execution of it. With a `defaultRandom()` here, a caller that forgot would get a perfectly
    // good row whose id names no Turn in the event log — and the janitor would close the wrong
    // thing, or nothing. Without one, forgetting is a not-null violation.
    const seed = await seedSession();

    await expect(
      sql`insert into turn_requests (session_id, user_id, kind, model)
          values (${seed.sessionId}::uuid, ${seed.userId}::uuid, 'turn', 'openai/gpt-5-mini')`,
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });
});

describe("claim", () => {
  it("skips a locked project, including more candidates than the retry limit", async () => {
    const blocked = await seedSession();
    const free = await seedSession();
    const otherBlocked = await Promise.all(Array.from({ length: 5 }, () => seedSession()));
    for (let index = 0; index < 6; index += 1) {
      const request = await enqueueTurn(blocked);
      await db
        .update(turnRequests)
        .set({ createdAt: sqlOf`now() - interval '1 minute'` })
        .where(eq(turnRequests.id, request.id));
    }
    for (const seed of otherBlocked) {
      const request = await enqueueTurn(seed);
      await db
        .update(turnRequests)
        .set({ createdAt: sqlOf`now() - interval '1 minute'` })
        .where(eq(turnRequests.id, request.id));
    }
    const blockedSessions = await db
      .select({ projectId: sessions.projectId })
      .from(sessions)
      .where(
        inArray(sessions.id, [
          blocked.sessionId,
          ...otherBlocked.map(({ sessionId }) => sessionId),
        ]),
      );
    const elsewhere = await enqueueTurn(free);
    let release = () => {};
    const drain = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holding = db.transaction(async (tx) => {
      await tx
        .select()
        .from(projects)
        .where(
          inArray(
            projects.id,
            blockedSessions.map(({ projectId }) => projectId),
          ),
        )
        .for("update");
      entered();
      await drain;
    });
    try {
      await locked;
      expect((await queue.claim("other-project"))?.id).toBe(elsewhere.id);
      expect(await queue.claim("locked-project")).toBeNull();
    } finally {
      release();
      await holding;
    }
    expect((await queue.claim("after-drain"))?.sessionId).toBe(blocked.sessionId);
  });

  it("answers null when nothing is queued", async () => {
    expect(await queue.claim("worker-1")).toBeNull();
  });

  it("leases the request and hands back everything needed to run it", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);

    const claimed = await queue.claim("worker-1");
    expect(claimed).toEqual({
      id,
      sessionId: seed.sessionId,
      userId: seed.userId,
      kind: "turn",
      message: "build me a thing",
      model: "openai/gpt-5-mini",
      billsToUser: false,
    });

    const row = await rowOf(id);
    expect(row?.state).toBe("leased");
    expect(row?.leaseOwner).toBe("worker-1");
    expect(row?.startedAt).not.toBeNull();
    // In the future, or the janitor would reclaim a lease taken a moment ago.
    expect(row?.leaseExpiresAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
  });

  it("takes the oldest queued request first", async () => {
    const first = await seedSession();
    const second = await seedSession();
    const older = await enqueueTurn(first, "first");
    await db
      .update(turnRequests)
      .set({ createdAt: sqlOf`now() - interval '1 minute'` })
      .where(eq(turnRequests.id, older.id));
    await enqueueTurn(second, "second");

    expect((await queue.claim("worker-1"))?.id).toBe(older.id);
  });

  it("leaves a second request on the same session queued while the first is held", async () => {
    const seed = await seedSession();
    const first = await enqueueTurn(seed, "first");
    const second = await enqueueTurn(seed, "second");

    expect((await queue.claim("worker-1"))?.id).toBe(first.id);
    // Not "waits for" — it steps over the session entirely and finds nothing else to do.
    expect(await queue.claim("worker-2")).toBeNull();
    expect((await rowOf(second.id))?.state).toBe("queued");
  });

  it("steps over a busy session to reach a request on a free one", async () => {
    const busy = await seedSession();
    const free = await seedSession();
    await enqueueTurn(busy, "first");
    const blocked = await enqueueTurn(busy, "second");
    await db
      .update(turnRequests)
      .set({ createdAt: sqlOf`now() - interval '1 minute'` })
      .where(eq(turnRequests.id, blocked.id));
    const other = await enqueueTurn(free, "elsewhere");

    await queue.claim("worker-1");
    // The blocked one is older, so a queue that only looked at age would answer null here.
    expect((await queue.claim("worker-2"))?.id).toBe(other.id);
  });

  it("never claims a request that was cancelled while queued", async () => {
    const seed = await seedSession();
    await enqueueTurn(seed);
    await queue.requestCancel(seed.sessionId);

    expect(await queue.claim("worker-1")).toBeNull();
  });

  it("does not re-claim a request that has already been settled", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.settle(id, "worker-1", "done");

    expect(await queue.claim("worker-2")).toBeNull();
    expect((await rowOf(id))?.state).toBe("done");
  });

  it("does not re-claim an orphaned request", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    // What the janitor will do, written directly: this ticket builds the state, not the sweep.
    await db.update(turnRequests).set({ state: "orphaned" }).where(eq(turnRequests.id, id));

    expect(await queue.claim("worker-2")).toBeNull();
  });

  it("gives one session to exactly one of two workers racing for it, unharming the loser", async () => {
    const seed = await seedSession();
    await enqueueTurn(seed, "first");
    await enqueueTurn(seed, "second");

    const [a, b] = await Promise.all([queue.claim("worker-1"), queue.claim("worker-2")]);

    // One lease, and the loser gets an empty answer rather than an error: the other request is
    // untouched and still queued for whenever the session frees up.
    expect([a, b].filter((claim) => claim !== null)).toHaveLength(1);
    const rows = await db
      .select()
      .from(turnRequests)
      .where(eq(turnRequests.sessionId, seed.sessionId));
    expect(rows.filter((row) => row.state === "leased")).toHaveLength(1);
    expect(rows.filter((row) => row.state === "queued")).toHaveLength(1);
  });

  it("moves on to the next candidate when the index refuses one", async () => {
    const busy = await seedSession();
    const free = await seedSession();
    const [before] = await db
      .select({ id: projects.id, revision: projects.computerRevision })
      .from(projects)
      .innerJoin(sessions, eq(sessions.projectId, projects.id))
      .where(eq(sessions.id, busy.sessionId));
    const first = await enqueueTurn(busy, "first");
    await enqueueTurn(busy, "second");
    const elsewhere = await enqueueTurn(free, "elsewhere");

    // The race, made deterministic. A lease on the session is taken and held *uncommitted*, so
    // the candidate query cannot see it — exactly what a worker a microsecond behind another one
    // sees — while the partial unique index can. The claim below therefore picks the second
    // request on the same session, blocks on the index, and is refused the moment this commits.
    let commit = () => {};
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let taken = () => {};
    const leaseTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holding = db.transaction(async (tx) => {
      await tx
        .update(turnRequests)
        .set({
          state: "leased",
          leaseOwner: "holder",
          leaseExpiresAt: sqlOf`now() + interval '1 minute'`,
        })
        .where(eq(turnRequests.id, first.id));
      taken();
      await held;
    });

    await leaseTaken;
    const claiming = queue.claim("worker-1");
    // Long enough for the claim to reach the index and block on it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    commit();
    await holding;

    // Not an error, and not an empty answer: the refusal costs one candidate, and the worker goes
    // on to find real work on a session nobody holds.
    expect((await claiming)?.id).toBe(elsewhere.id);
    const [after] = await db
      .select({ revision: projects.computerRevision })
      .from(projects)
      .where(eq(projects.id, before!.id));
    expect(after?.revision).toBe(before!.revision);
  });

  it.each([1, 2, 3, 4, 5])(
    "gives a hundred workers a hundred sessions with no collisions, burst %i",
    async () => {
      const seeds = await Promise.all(Array.from({ length: 100 }, () => seedSession()));
      await Promise.all(seeds.map((seed) => enqueueTurn(seed)));

      const claims = await Promise.all(
        Array.from({ length: 100 }, (_, index) => queue.claim(`worker-${index}`)),
      );

      const leased = claims.filter((claim) => claim !== null);
      expect(leased).toHaveLength(100);
      // Distinct requests and distinct sessions: the failure this guards is two workers handed the
      // same row, which would show up as a duplicate in either set.
      expect(new Set(leased.map((claim) => claim.id)).size).toBe(100);
      expect(new Set(leased.map((claim) => claim.sessionId)).size).toBe(100);
    },
  );
});

describe("renew", () => {
  it("pushes the expiry out and reports no cancellation", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLease(id);

    expect(await queue.renew(id, "worker-1")).toEqual({ held: true, cancelRequested: false });
    expect((await rowOf(id))?.leaseExpiresAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
  });

  it("reports a cancellation in the same answer", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.requestCancel(seed.sessionId);

    expect(await queue.renew(id, "worker-1")).toEqual({ held: true, cancelRequested: true });
  });

  it("reports the lease lost to a worker that no longer owns it", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    // What a janitor reclaiming an expired lease and a second worker taking it looks like from
    // inside the first worker, which is still alive and still thinks it holds the session.
    await db.update(turnRequests).set({ leaseOwner: "worker-2" }).where(eq(turnRequests.id, id));

    expect(await queue.renew(id, "worker-1")).toEqual({ held: false });
  });

  it("reports the lease lost once the request has reached a terminal state", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await db.update(turnRequests).set({ state: "orphaned" }).where(eq(turnRequests.id, id));

    // Without the state predicate this would revive a request the janitor had closed out, and the
    // session would hold two writers.
    expect(await queue.renew(id, "worker-1")).toEqual({ held: false });
  });

  it("reports the lease lost for a request that does not exist", async () => {
    expect(await queue.renew(randomUUID(), "worker-1")).toEqual({ held: false });
  });
});

describe("settle", () => {
  it("moves a held request to done and frees the session", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed, "first");
    const next = await enqueueTurn(seed, "second");
    await queue.claim("worker-1");

    expect(await queue.settle(id, "worker-1", "done")).toBe(true);
    const row = await rowOf(id);
    expect(row?.state).toBe("done");
    expect(row?.finishedAt).not.toBeNull();
    // Who ran it stays readable; only `state` decides whether the index applies. The deadline
    // does not — a stale one on a settled row would read as a lease worth reclaiming.
    expect(row?.leaseOwner).toBe("worker-1");
    expect(row?.leaseExpiresAt).toBeNull();
    expect((await queue.claim("worker-2"))?.id).toBe(next.id);
  });

  it("records a failure as its own terminal state", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");

    expect(await queue.settle(id, "worker-1", "failed")).toBe(true);
    expect((await rowOf(id))?.state).toBe("failed");
  });

  it("refuses a worker that no longer owns the lease", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await db.update(turnRequests).set({ leaseOwner: "worker-2" }).where(eq(turnRequests.id, id));

    // A zombie worker settling somebody else's in-flight request would end a turn that is still
    // running, from a process that has nothing to do with it.
    expect(await queue.settle(id, "worker-1", "done")).toBe(false);
    expect((await rowOf(id))?.state).toBe("leased");
  });
});

describe("anyLeased", () => {
  it("is false for sessions with nothing in flight", async () => {
    const seed = await seedSession();

    expect(await queue.anyLeased([seed.sessionId])).toBe(false);
    // And for a request nobody has claimed yet: a queued turn creates no sandbox and holds
    // nothing, so a project whose only request is waiting for a worker is closable.
    await enqueueTurn(seed);
    expect(await queue.anyLeased([seed.sessionId])).toBe(false);
  });

  it("is true while another process holds the lease", async () => {
    // The whole point of moving this off the in-memory registry: nothing in *this* object claimed
    // the request, and it still reads as busy.
    const seed = await seedSession();
    await enqueueTurn(seed);
    await new PostgresTurnQueue(db, { claims: null }).claim("some-other-pod");

    expect(await queue.anyLeased([seed.sessionId])).toBe(true);
  });

  it("goes quiet again once the turn is settled", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.settle(id, "worker-1", "done");

    expect(await queue.anyLeased([seed.sessionId])).toBe(false);
  });

  it("answers across a project's sessions, and about those alone", async () => {
    // A sandbox belongs to the project a set of sessions share, so the question is asked about all
    // of them at once — and a busy session elsewhere in the cluster must not make them all busy.
    const busy = await seedSession();
    const quiet = await seedSession();
    const stranger = await seedSession();
    await enqueueTurn(busy);
    await enqueueTurn(stranger);
    await queue.claim("worker-1");
    await queue.claim("worker-2");

    expect(await queue.anyLeased([quiet.sessionId, busy.sessionId])).toBe(true);
    expect(await queue.anyLeased([quiet.sessionId])).toBe(false);
  });

  it("is false for no sessions at all", async () => {
    // A project with no sessions is not busy. Asked because `= any('{}')` is the sort of thing
    // that quietly becomes `in ()` and fails to parse.
    expect(await queue.anyLeased([])).toBe(false);
  });
});

describe("requestCancel", () => {
  it("fails a queued request outright, so it can never be claimed", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);

    expect(await queue.requestCancel(seed.sessionId)).toEqual({ cancelled: true, was: "queued" });
    const row = await rowOf(id);
    expect(row?.state).toBe("failed");
    expect(row?.cancelRequested).toBe(true);
    expect(row?.finishedAt).not.toBeNull();
    expect(await queue.claim("worker-1")).toBeNull();
  });

  it("only flags a leased request, leaving the abort to the worker holding it", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");

    expect(await queue.requestCancel(seed.sessionId)).toEqual({
      cancelled: true,
      was: "leased",
      requestId: id,
    });
    const row = await rowOf(id);
    expect(row?.state).toBe("leased");
    expect(row?.cancelRequested).toBe(true);
  });

  it("reports nothing to cancel when the session is idle", async () => {
    const seed = await seedSession();
    expect(await queue.requestCancel(seed.sessionId)).toEqual({ cancelled: false });
  });

  it("reports nothing to cancel once the request has settled", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.settle(id, "worker-1", "done");

    expect(await queue.requestCancel(seed.sessionId)).toEqual({ cancelled: false });
  });

  it("still reports a cancel for a leased request that was already cancelled", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.requestCancel(seed.sessionId);

    // A second click, before the worker has stopped. Answering "there is nothing to cancel" would
    // be the opposite of what is true: the turn is running.
    expect(await queue.requestCancel(seed.sessionId)).toEqual({
      cancelled: true,
      was: "leased",
      requestId: id,
    });
  });

  it("names the running request, not the follow-up it failed behind it", async () => {
    // A notification is only as good as this id. The queued row is flagged by the same statement,
    // and naming it instead would wake nobody and leave the turn running until its next renewal.
    const seed = await seedSession();
    const running = await enqueueTurn(seed);
    await queue.claim("worker-1");
    const followUp = await enqueueTurn(seed);

    expect(await queue.requestCancel(seed.sessionId)).toEqual({
      cancelled: true,
      was: "leased",
      requestId: running.id,
    });
    expect((await rowOf(followUp.id))?.state).toBe("failed");
  });

  it("touches no other session", async () => {
    const mine = await seedSession();
    const theirs = await seedSession();
    const other = await enqueueTurn(theirs);
    await enqueueTurn(mine);

    await queue.requestCancel(mine.sessionId);
    expect((await rowOf(other.id))?.state).toBe("queued");
  });

  it("still reaches a request that is claimed in the same instant", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);

    // The race the single statement exists for: whichever order these land in, the request must
    // end up either failed-while-queued or flagged-while-leased, and never claimed *and* running
    // unaware of the cancellation.
    const [, outcome] = await Promise.all([
      queue.claim("worker-1"),
      queue.requestCancel(seed.sessionId),
    ]);

    expect(outcome.cancelled).toBe(true);
    const row = await rowOf(id);
    expect(row?.cancelRequested).toBe(true);
    if (row?.state === "leased") {
      expect(await queue.renew(id, "worker-1")).toEqual({ held: true, cancelRequested: true });
    } else {
      expect(row?.state).toBe("failed");
    }
  });
});

describe("orphanExpired", () => {
  it("retains the durable manual command in both orphan projections across a restart", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed, "/compact");
    await queue.claim("worker-that-exits");
    await expireLease(id);
    const expected = [{ id, sessionId: seed.sessionId, kind: "turn", message: "/compact" }];
    expect(await queue.orphanExpired()).toEqual(expected);
    const restarted = new PostgresTurnQueue(db, { claims: null });
    expect(await restarted.unannouncedOrphans()).toEqual(expected);
    expect(await restarted.claim("next-worker")).toBeNull();
    await restarted.markOrphanAnnounced(id);
    expect(await restarted.unannouncedOrphans()).toEqual([]);
  });

  /** Just past expiry, and well inside the grace: where the worker has yet to notice. */
  async function expireLeaseWithinGrace(id: string): Promise<void> {
    await db
      .update(turnRequests)
      .set({ leaseExpiresAt: sqlOf`now() - interval '5 seconds'` })
      .where(eq(turnRequests.id, id));
  }

  it("leaves an expired lease alone until the grace window has passed", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLeaseWithinGrace(id);

    // The fence, not a timeout: the worker learns it is a zombie on its next renewal, and
    // reclaiming before then is what would put two writers on one session.
    expect(await queue.orphanExpired()).toEqual([]);
    expect((await rowOf(id))?.state).toBe("leased");
  });

  it("orphans a lease that ran out longer ago than the grace", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLease(id);

    expect(await queue.orphanExpired()).toEqual([
      { id, sessionId: seed.sessionId, kind: "turn", message: "build me a thing" },
    ]);

    const row = await rowOf(id);
    expect(row?.state).toBe("orphaned");
    // The marker that its terminal events are still owed, and the record of when its worker
    // went silent.
    expect(row?.finishedAt).toBeNull();
    expect(row?.leaseExpiresAt).not.toBeNull();
  });

  it("holds the session until it orphans, so a zombie never shares it", async () => {
    const seed = await seedSession();
    const first = await enqueueTurn(seed, "first");
    await queue.claim("worker-1");
    const second = await enqueueTurn(seed, "second");
    await expireLease(first.id);

    // The index is over `state = 'leased'` and knows nothing about the clock, which is what
    // keeps the grace window meaningful at all.
    expect(await queue.claim("worker-2")).toBeNull();

    await queue.orphanExpired();
    expect((await queue.claim("worker-2"))?.id).toBe(second.id);
  });

  it("never re-claims an orphaned request", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLease(id);
    await queue.orphanExpired();

    expect(await queue.claim("worker-2")).toBeNull();
    expect((await rowOf(id))?.state).toBe("orphaned");
  });

  it("hands a row to exactly one of two janitors running at once", async () => {
    const seeds = await Promise.all(Array.from({ length: 8 }, () => seedSession()));
    const ids: string[] = [];
    for (const seed of seeds) {
      const { id } = await enqueueTurn(seed);
      await queue.claim("worker-1");
      await expireLease(id);
      ids.push(id);
    }

    const sweeps = await Promise.all([
      queue.orphanExpired(),
      queue.orphanExpired(),
      queue.orphanExpired(),
    ]);

    const taken = sweeps.flat().map((request) => request.id);
    expect(taken).toHaveLength(new Set(taken).size);
    // Between them they take everything: `skip locked` steps over a row another janitor holds,
    // and that row is returned to whoever does hold it.
    expect(new Set(taken)).toEqual(new Set(ids));
  });

  it("bounds overlapping janitors and skips held rows in expiry order", async () => {
    const seeds = await Promise.all(Array.from({ length: 5 }, () => seedSession()));
    const ids: string[] = [];
    for (const seed of seeds) {
      const { id } = await enqueueTurn(seed);
      await queue.claim("worker-1");
      await db
        .update(turnRequests)
        .set({ leaseExpiresAt: sqlOf`now() - (${5 - ids.length} * interval '1 hour')` })
        .where(eq(turnRequests.id, id));
      ids.push(id);
    }

    await db.transaction(async (tx) => {
      const first = await new PostgresTurnQueue(tx, { claims: null }).orphanExpired(2);
      expect(new Set(first.map(({ id }) => id))).toEqual(new Set(ids.slice(0, 2)));
      // The first janitor still holds its transaction open. A second connection must take
      // the next batch immediately, rather than wait for or return those same requests.
      const second = await queue.orphanExpired(2);
      expect(new Set(second.map(({ id }) => id))).toEqual(new Set(ids.slice(2, 4)));
    });
    expect((await queue.orphanExpired(2)).map(({ id }) => id)).toEqual(ids.slice(4));
    expect(await queue.orphanExpired(2)).toEqual([]);
    for (const id of ids) {
      expect(await queue.renew(id, "worker-1")).toEqual({ held: false });
      expect(await queue.settle(id, "worker-1", "done")).toBe(false);
      expect((await rowOf(id))?.finishedAt).toBeNull();
    }
  });

  it("leaves a request its worker settled alone", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.settle(id, "worker-1", "done");
    await expireLease(id);

    expect(await queue.orphanExpired()).toEqual([]);
    expect((await rowOf(id))?.state).toBe("done");
  });

  it("rejects invalid limits without orphaning a lease", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLease(id);
    for (const limit of [-1, Number.NaN]) {
      await expect(queue.orphanExpired(limit)).rejects.toThrow();
      expect((await rowOf(id))?.state).toBe("leased");
    }
  });

  it("takes no more than the limit when the planner re-runs the locking subquery", async () => {
    const seeds = await Promise.all(Array.from({ length: 3 }, () => seedSession()));
    for (const seed of seeds) {
      const { id } = await enqueueTurn(seed);
      await queue.claim("worker-1");
      await expireLease(id);
    }

    // With these paths switched off for its one connection, Postgres plans a membership test
    // against the sweep's subquery as a nested-loop semi-join that re-runs that subquery once per
    // row it updates. That plan is legal, and a table's statistics can make it the cheapest, so
    // the limit has to hold under it rather than under whichever plan an empty table happens to
    // get. Startup parameters rather than `set`, so no pooled connection can miss them.
    const forced = postgres(testDatabaseUrl(), {
      max: 1,
      connection: {
        enable_hashjoin: "off",
        enable_mergejoin: "off",
        enable_material: "off",
        enable_hashagg: "off",
        enable_sort: "off",
      },
    });
    try {
      const [setting] = await forced`show enable_hashagg`;
      expect(setting?.enable_hashagg).toBe("off");

      const sweeper = new PostgresTurnQueue(drizzle(forced), { claims: null });
      expect(await sweeper.orphanExpired(2)).toHaveLength(2);
      expect(await sweeper.orphanExpired(2)).toHaveLength(1);
    } finally {
      await forced.end();
    }
  });
});

describe("unannouncedOrphans", () => {
  it("offers an orphan until its terminal events are recorded as written", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await expireLease(id);
    await queue.orphanExpired();

    expect(await queue.unannouncedOrphans()).toEqual([
      { id, sessionId: seed.sessionId, kind: "turn", message: "build me a thing" },
    ]);

    await queue.markOrphanAnnounced(id);
    expect(await queue.unannouncedOrphans()).toEqual([]);
    expect((await rowOf(id))?.finishedAt).not.toBeNull();
  });

  it("refuses a mark for a request that is not an orphan", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    // Nothing has been interrupted, so there is nothing to announce. A mark that landed anyway
    // would set the marker on a row that later becomes an orphan, whose terminal events would
    // then never be written.
    await queue.markOrphanAnnounced(id);

    await queue.claim("worker-1");
    await expireLease(id);
    await queue.orphanExpired();

    expect((await queue.unannouncedOrphans()).map((request) => request.id)).toEqual([id]);
  });

  it("offers the longest-abandoned orphan first", async () => {
    const seeds = await Promise.all([seedSession(), seedSession()]);
    const ids: string[] = [];
    for (const seed of seeds) {
      const { id } = await enqueueTurn(seed);
      await queue.claim("worker-1");
      ids.push(id);
    }

    // The first one has been abandoned an hour longer than the second.
    await expireLease(ids[0] ?? "");
    await db
      .update(turnRequests)
      .set({ leaseExpiresAt: sqlOf`now() - interval '5 minutes'` })
      .where(eq(turnRequests.id, ids[1] ?? ""));
    await queue.orphanExpired();

    expect((await queue.unannouncedOrphans()).map((request) => request.id)).toEqual(ids);
  });

  it("ignores everything a worker settled itself", async () => {
    const seed = await seedSession();
    const { id } = await enqueueTurn(seed);
    await queue.claim("worker-1");
    await queue.settle(id, "worker-1", "failed");

    expect(await queue.unannouncedOrphans()).toEqual([]);
  });
});

it("reports queued and leased activity until settlement, including cancellation and other sessions", async () => {
  const seed = await seedSession();
  const { sessionId } = seed;
  const request = await enqueueTurn(seed);
  expect(await queue.hasPending(sessionId)).toBe(true);
  expect(await queue.hasPending("00000000-0000-4000-8000-000000000099")).toBe(false);
  await queue.claim("activity-worker");
  expect(await queue.hasPending(sessionId)).toBe(true);
  await queue.requestCancel(sessionId);
  expect(await queue.hasPending(sessionId)).toBe(true);
  await queue.settle(request.id, "activity-worker", "failed");
  expect(await queue.hasPending(sessionId)).toBe(false);
  await enqueueTurn(seed, "/compact");
  expect(await queue.hasPending(sessionId)).toBe(true);
  await queue.requestCancel(sessionId);
  expect(await queue.hasPending(sessionId)).toBe(false);
});

it("persists and claims an app test's job identity through a fresh adapter", async () => {
  const owner = await seedSession();
  const jobId = randomUUID();
  const { id } = await enqueueRequest(queue, {
    ...owner,
    kind: "test",
    message: jobId,
    model: "anthropic/claude-sonnet-5",
    billsToUser: true,
  });
  const restarted = new PostgresTurnQueue(db, { claims: null });
  expect(await restarted.claim("test-worker")).toMatchObject({
    id,
    kind: "test",
    message: jobId,
    billsToUser: true,
  });
  expect(await restarted.anyLeased([owner.sessionId])).toBe(true);
});

steerQueueContract("PostgresTurnQueue", () => ({ queue, session: seedSession }));

describe("steering against the end of a request", () => {
  /**
   * Polls until this many statements are waiting on a lock, so an interleaving is staged, not hoped
   * for. `pg_locks` covers the whole server, where other workers' files stage lock waits of their
   * own, so only this database's backends count.
   */
  async function waiters(atLeast: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
        where not l.granted and a.datname = current_database()`;
      if ((row?.n ?? 0) >= atLeast) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`fewer than ${atLeast} statements ever waited on a lock`);
  }

  it("never admits a steer to a request that is closing without resolving it", async () => {
    // The window that matters: an admission has read the request as open and not yet inserted
    // its row, while the worker closes the request. A blocker holding an uncommitted row with the
    // steer's own id parks the admission exactly there — its insert waits on the primary key.
    const seed = await seedSession();
    const { id: requestId } = await enqueueTurn(seed);
    await queue.claim("worker-a");
    const steerId = randomUUID();

    const blocker = await sql.reserve();
    try {
      await blocker`begin`;
      await blocker`
        insert into turn_steers (id, session_id, user_id, request_id, message, model)
        values (${steerId}, ${seed.sessionId}, ${seed.userId}, ${requestId}, 'blocker', 'm')`;

      const admitting = queue.steer({
        id: steerId,
        ...seed,
        message: "use Postgres instead",
        model: "openai/gpt-5-mini",
        billsToUser: false,
      });
      await waiters(1);

      // Admission holds the request's row, so the close waits for it rather than resolving the
      // steers it can see now — which do not yet include this one.
      const closing = queue.close(requestId, "worker-a", "defer");
      await Promise.race([waiters(2), closing]);
      await blocker`rollback`;

      const [admitted, closed] = await Promise.all([admitting, closing]);
      expect(admitted).toEqual({ as: "steer", requestId });
      expect(closed.deferred.map((steer) => steer.id)).toEqual([steerId]);
      expect(await queue.steersOf(requestId)).toEqual([
        { id: steerId, text: "use Postgres instead", state: "deferred" },
      ]);
    } finally {
      blocker.release();
    }
  });

  /** A message to a session, under a fresh id unless the test is retrying one. */
  function message(seed: { sessionId: string; userId: string }, text = "use Postgres instead") {
    return {
      id: randomUUID(),
      ...seed,
      message: text,
      model: "openai/gpt-5-mini",
      billsToUser: false,
    };
  }

  /**
   * Holds the leased request's row the way an admission in progress does, starts `admissions`
   * against it, and lets them go only once every one of them is waiting on that row — so they
   * re-read the request one after another, which is the interleaving a race would have to win.
   */
  async function afterHeldRow<T>(requestId: string, admissions: () => Promise<T>[]): Promise<T[]> {
    const blocker = await sql.reserve();
    try {
      await blocker`begin`;
      await blocker`select id from turn_requests where id = ${requestId} for no key update`;
      const started = admissions();
      await waiters(started.length);
      await blocker`commit`;
      return await Promise.all(started);
    } finally {
      blocker.release();
    }
  }

  it("lands a retried message once when the retries race for the backlog's last place", async () => {
    // Both attempts look for the id before either has written it, so neither finds the other. The
    // first to the row joins and fills the backlog; the second must not then see a full backlog
    // and queue the same words again as a turn of their own.
    const seed = await seedSession();
    const { id: requestId } = await enqueueTurn(seed);
    await queue.claim("worker-a");
    for (let index = 1; index < MAX_WAITING_STEERS; index += 1)
      await queue.steer(message(seed, `steer ${index}`));
    const retried = message(seed);

    const answers = await afterHeldRow(requestId, () => [
      queue.steer(retried),
      queue.steer(retried),
    ]);

    expect(answers).toEqual([
      { as: "steer", requestId },
      { as: "steer", requestId },
    ]);
    expect(await queue.getStatus({ id: retried.id, ...seed })).toBeNull();
    // And the request still closes, resolving every steer it holds.
    const closed = await queue.close(requestId, "worker-a", "defer");
    expect(closed.deferred.map((steer) => steer.id)).toContain(retried.id);
    expect((await queue.steersOf(requestId)).filter((steer) => steer.state === "pending")).toEqual(
      [],
    );
  });

  it("admits no more than the backlog allows when two messages race for its last place", async () => {
    // What counting under the row's lock is for: a lock two admissions could hold at once would let
    // both count the same backlog and both join.
    const seed = await seedSession();
    const { id: requestId } = await enqueueTurn(seed);
    await queue.claim("worker-a");
    for (let index = 1; index < MAX_WAITING_STEERS; index += 1)
      await queue.steer(message(seed, `steer ${index}`));

    const answers = await afterHeldRow(requestId, () => [
      queue.steer(message(seed, "first")),
      queue.steer(message(seed, "second")),
    ]);

    expect(answers.map((answer) => answer.as).sort()).toEqual(["steer", "turn"]);
    expect(
      (await queue.steersOf(requestId)).filter((steer) => steer.state === "pending"),
    ).toHaveLength(MAX_WAITING_STEERS);
  });

  it("lands a retried message once when a claim falls between its two attempts", async () => {
    // Two attempts at one id that target different things hold no row in common: the first finds
    // nothing running and queues a turn, a worker then claims a request, and the second finds that
    // request to join. Neither can see the other's uncommitted row. A blocker holding an
    // uncommitted turn under the same id parks the first attempt on the primary key, after it has
    // decided and before it commits, which is the whole of that window.
    const seed = await seedSession();
    const { id: requestId } = await enqueueTurn(seed);
    const retried = message(seed);

    const blocker = await sql.reserve();
    try {
      await blocker`begin`;
      await blocker`
        insert into turn_requests (id, session_id, user_id, kind, message, model)
        values (${retried.id}, ${seed.sessionId}, ${seed.userId}, 'turn', 'blocker', 'm')`;

      const first = queue.steer(retried);
      await waiters(1);
      expect((await queue.claim("worker-a"))?.id).toBe(requestId);
      const second = queue.steer(retried);
      // The second waits for the first to finish; without that it answers at once, and the poll
      // is left to give up on its own.
      await Promise.race([waiters(2).catch(() => undefined), second]);
      await blocker`rollback`;

      expect(await Promise.all([first, second])).toEqual([{ as: "turn" }, { as: "turn" }]);
      expect(await queue.steersOf(requestId)).toEqual([]);
      expect(await queue.getStatus({ id: retried.id, ...seed })).toEqual({
        id: retried.id,
        state: "queued",
      });
    } finally {
      blocker.release();
    }
  });

  it("lands every message of a burst exactly once while the request closes under it", async () => {
    const seed = await seedSession();
    const { id: requestId } = await enqueueTurn(seed);
    await queue.claim("worker-a");
    const ids = Array.from({ length: 12 }, () => randomUUID());

    const admissions = ids.map((id) =>
      queue.steer({ id, ...seed, message: id, model: "openai/gpt-5-mini", billsToUser: false }),
    );
    const closed = await queue.close(requestId, "worker-a", "defer");
    const admitted = await Promise.all(admissions);

    const deferred = new Set(closed.deferred.map((steer) => steer.id));
    for (const [index, id] of ids.entries()) {
      const status = await queue.getStatus({ id, ...seed });
      // A steer the close resolved, or a turn of its own: never both, never neither.
      if (admitted[index]?.as === "steer") expect(deferred.has(id)).toBe(true);
      else expect(deferred.has(id)).toBe(false);
      expect(status?.state).toBe("queued");
    }
    expect((await queue.steersOf(requestId)).filter((steer) => steer.state === "pending")).toEqual(
      [],
    );
  });
});
