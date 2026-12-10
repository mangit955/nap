import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AnthropicClient,
  type AnthropicMessage,
  ClaudeProvider,
} from "@nap/agent/claude-provider";
import { ModelBaseUrlSchema } from "@nap/agent/model-endpoint";
import { ScriptedLLMProvider } from "@nap/agent/testing/scripted-llm-provider";
import { GatedPageCapture } from "@nap/capture/testing/gated-page-capture";
import { enqueueRequest } from "@nap/db/testing/enqueue-request";
import { InMemoryCapacityReconciler } from "@nap/db/testing/in-memory-capacity-reconciler";
import { InMemoryEventBus } from "@nap/db/testing/in-memory-event-bus";
import { InMemoryEventStore } from "@nap/db/testing/in-memory-event-store";
import { InMemoryGitHubStore } from "@nap/db/testing/in-memory-github-store";
import { InMemoryProjectComputerAccess } from "@nap/db/testing/in-memory-project-computer-access";
import { InMemoryProjectSandboxStore } from "@nap/db/testing/in-memory-project-sandbox-store";
import { FAKE_OWNER, InMemoryProjectStore } from "@nap/db/testing/in-memory-project-store";
import { InMemorySandboxCapacity } from "@nap/db/testing/in-memory-sandbox-capacity";
import { InMemorySessionStore } from "@nap/db/testing/in-memory-session-store";
import { InMemorySnapshotStore } from "@nap/db/testing/in-memory-snapshot-store";
import { InMemorySweepLock } from "@nap/db/testing/in-memory-sweep-lock";
import { InMemoryTurnQueue } from "@nap/db/testing/in-memory-turn-queue";
import { InMemoryTurnRateLimiter } from "@nap/db/testing/in-memory-turn-rate-limiter";
import { InMemoryUserKeyStore } from "@nap/db/testing/in-memory-user-key-store";
import { ABANDONED_COMPUTER_NOTICE } from "@nap/runtime/project-computer";
import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { FakeSandboxDesktop } from "@nap/sandbox/testing/fake-sandbox-desktop";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { COMMIT_COMMAND, committed, NOTHING_COMMITTED } from "@nap/sandbox/testing/script-git";
import { ComputerControlGrantSchema } from "@nap/shared/computer-access";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";
import { ABANDON_AFTER_MS } from "@nap/shared/ports/project-computer-access";
import type { SteerQueue } from "@nap/shared/ports/steer-queue";
import type { TurnQueue } from "@nap/shared/ports/turn-queue";
import type { TurnRateLimiter } from "@nap/shared/ports/turn-rate-limit";
import { InMemoryObjectStore } from "@nap/storage/testing/in-memory-object-store";
import { WSContext, type WSEvents } from "hono/ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptionKeyFrom, seal } from "./account/secret-box.ts";
import { composeNap, type NapDeps } from "./compose.ts";
import { GitHubApp } from "./github/app.ts";
import { createLogger } from "./logger.ts";

/**
 * The composition, assembled from nothing but fakes.
 *
 * This is the test the "one store and one bus per process" gotcha said did not exist: until
 * `composeNap` there was no way to build the whole system without a database, a sandbox
 * provider and a model account, so boot wiring was only ever proven by running it. What is
 * asserted here is deliberately shallow — every part has its own tests — and what matters is
 * that the wiring holds: the routes are mounted, they reach the stores they were given, and
 * the reaper sweeps.
 */

const CONFIG: NapDeps["config"] = {
  NAP_WEB_ORIGIN: "http://localhost:3000",
  NAP_FREE_MODEL: "openai/gpt-5.6-luna",
  NAP_MAX_STEPS: 4,
  NAP_CONTEXT_BUDGET_TOKENS: 10_000,
  NAP_MAX_SANDBOXES_PER_USER: 2,
  NAP_FREE_MAX_SANDBOXES_PER_USER: 1,
  NAP_MAX_SANDBOXES_TOTAL: 10,
  NAP_SANDBOX_TTL_MINUTES: 30,
  NAP_REAP_IDLE_MINUTES: 10,
  NAP_VIEWER_KEEP_WARM_MINUTES: 60,
  NAP_REAP_INTERVAL_SECONDS: 60,
  NAP_JANITOR_INTERVAL_SECONDS: 60,
  NAP_WORKER_CONCURRENCY: 4,
  NAP_WORKER_FALLBACK_POLL_SECONDS: 5,
  // Short, because a test that leaves a turn hanging should fail rather than wait ten minutes for
  // the teardown's drain.
  NAP_DRAIN_TIMEOUT_SECONDS: 1,
  NAP_CAPTURE_CONCURRENCY: 1,
};

/** 32 bytes of base64, which is all `encryptionKeyFrom` asks of it. */
const SECRET = Buffer.alloc(32, 7).toString("base64");

/** The routes validate the shape of an id before they look it up, so it has to be a real one. */
const PROJECT = "6f0a6f2c-2d2f-4a1e-9d31-6c9f2f0f4b21";

/** The one session that project holds, for the tests that run something in it. */
const SESSION = "9b2c1a30-4f5e-4c7a-8e1d-2b3c4d5e6f70";

const stopping: Array<{ stop: () => void | Promise<void> }> = [];

/**
 * A sandbox that answers the commands a turn really runs, git included.
 *
 * `InMemorySandboxManager` throws on anything nobody scripted, which is right for a test that is
 * about one command and wrong for one that drives a whole turn through the runtime.
 */
function turnableSandbox(): InMemorySandboxManager {
  return new InMemorySandboxManager({
    defaultExec: () => ({ exitCode: 0, stdout: "" }),
    serves: [TEMPLATE_DEV_PORT],
    seed: { [`${PROJECT_ROOT_PATH}/package.json`]: JSON.stringify({ scripts: {} }) },
  })
    .script(/git rev-parse HEAD/, { exitCode: 0, stdout: `${"0".repeat(40)}\n` })
    .script(COMMIT_COMMAND, NOTHING_COMMITTED);
}

/** A project that owns one session, which is what the admission route's checks look for. */
function projectHolding(sessionId: string): InMemoryProjectStore {
  return new InMemoryProjectStore([
    {
      projectId: PROJECT,
      name: "a thing",
      status: "idle",
      sandboxId: null,
      updatedAt: new Date().toISOString(),
      sessionIds: [sessionId],
    },
  ]);
}

/**
 * A model that answers in prose and asks for no tools, twice over.
 *
 * Two scripted turns because two requests are in flight: whichever of them continues a job runs a
 * turn of its own, and `ScriptedLLMProvider` throws past the end of its script rather than
 * inventing an answer.
 */
function chattyProvider(): ScriptedLLMProvider {
  return new ScriptedLLMProvider([[{ text: "Added the toggle." }], [{ text: "Nothing left." }]]);
}

afterEach(async () => {
  // A composition owns a timer and a claiming loop, so a test that forgets to stop them holds
  // the runner open.
  while (stopping.length > 0) await stopping.pop()?.stop();
});

function computerStore(sandboxId: string | null) {
  const access = new InMemoryProjectComputerAccess();
  access.setProject({
    projectId: PROJECT,
    userId: FAKE_OWNER,
    sessionIds: [SESSION],
    sandboxId,
    revision: "72a3e710-65bf-420e-8cea-d4aa8e0b2f7d",
  });
  return access;
}
function compose(overrides: Partial<NapDeps> = {}) {
  const queue = overrides.queue ?? new InMemoryTurnQueue();
  const access = overrides.computerAccess?.access ?? computerStore(null);
  if (queue instanceof InMemoryTurnQueue && access instanceof InMemoryProjectComputerAccess)
    queue.attachComputerAccess(access);
  const composed = composeNap({
    config: CONFIG,
    logger: createLogger({ level: "silent" }, { write: () => {} }),
    sessions: new InMemorySessionStore(),
    projects: new InMemoryProjectStore(),
    queue,
    ...(overrides.desktop ? { computerAccess: { access, secret: "test-control-secret" } } : {}),
    projectSandboxes: new InMemoryProjectSandboxStore(),
    capacity: new InMemorySandboxCapacity(),
    // Per-process limiters, which is exactly what a test wants and exactly what a deployment
    // must not have: one of these per replica is one allowance per replica.
    rateLimits: {
      rate: new InMemoryTurnRateLimiter({ limit: 15, windowMs: 60 * 60 * 1000 }),
      freeRate: new InMemoryTurnRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 }),
    },
    snapshots: new InMemorySnapshotStore(),
    userKeys: new InMemoryUserKeyStore(),
    events: new InMemoryEventStore(),
    bus: new InMemoryEventBus(),
    cancels: null,
    claims: null,
    sessionList: null,
    sandbox: new InMemorySandboxManager(),
    objects: new InMemoryObjectStore(),
    provider: new ScriptedLLMProvider([]),
    encryptionKey: encryptionKeyFrom(SECRET),
    verifyKey: async () => ({ ok: true }),
    createProject: async ({ userId }) => {
      const projectId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      void userId;
      return { projectId, sessionId };
    },
    authenticate: async () => ({ userId: FAKE_OWNER, isAnonymous: false }),
    upgradeWebSocket: async (_c: unknown, _events: WSEvents) => new Response(null),
    ...overrides,
  });

  stopping.push(composed.reaper, composed.janitor, composed.worker);
  return composed;
}

describe("composeNap", () => {
  it("composes the product's reviewer so its last call can only report", () => {
    // `NapReviewer` is tested with the option on, but `composeNap` builds its reviewer itself and
    // offers no handle on it: a composition that drops the option passes every test of the parts.
    // Without it, a review that spends its steps running commands ends `failed` and blocks nothing.
    const source = readFileSync(join(import.meta.dirname, "compose.ts"), "utf8");
    expect(source).toMatch(/new NapReviewer\(\{[^}]*reportAfterLastStep: true[^}]*\}\)/);
  });

  it("mounts the routes the API serves", async () => {
    const { app } = compose();

    const health = await app.request("/health");
    expect(health.status).toBe(200);

    // The two probe endpoints are the composition's, not boot's — a k8s manifest pointing at a
    // route only `index.ts` knows how to mount would be a deployment that fails on the kubelet's
    // first poll rather than in a test.
    expect((await app.request("/livez")).status).toBe(200);
    expect((await app.request("/readyz")).status).toBe(200);

    const projects = await app.request("/projects");
    expect(projects.status).toBe(200);
    await expect(projects.json()).resolves.toEqual({ projects: [] });
  });

  it("hands the readiness probe to /readyz, where a down database becomes a 503", async () => {
    // Wired separately from `health`, so this is the assertion that it is wired at all: a probe
    // built in boot and dropped on the floor here would look exactly like a healthy pod.
    const { app } = compose({
      readiness: async () => ({ status: "degraded", checks: { database: "down" } }),
    });

    expect((await app.request("/readyz")).status).toBe(503);
    // And the process is still alive, which is the whole reason the two are separate endpoints.
    expect((await app.request("/livez")).status).toBe(200);
  });

  it("reads and writes through the stores it was handed", async () => {
    const projects = new InMemoryProjectStore([
      {
        projectId: PROJECT,
        name: "a thing",
        status: "idle",
        sandboxId: null,
        updatedAt: new Date().toISOString(),
        sessionIds: ["session-1"],
      },
    ]);
    const { app } = compose({ projects });

    const listed = await app.request("/projects");
    const body = (await listed.json()) as { projects: Array<{ projectId: string }> };
    expect(body.projects.map((project) => project.projectId)).toEqual([PROJECT]);

    // One store reached the route that lists *and* the route that removes. Two would leave both
    // routes answering perfectly while the second one had no effect on the first.
    const deleted = await app.request(`/projects/${PROJECT}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);

    const after = await app.request("/projects");
    await expect(after.json()).resolves.toEqual({ projects: [] });
  });

  it("still refuses a caller it cannot identify", async () => {
    // Composing with fakes must not compose away the gate in front of every route.
    const { app } = compose({ authenticate: async () => null });

    const res = await app.request("/projects");
    expect(res.status).toBe(401);
  });

  it("reconciles sandbox capacity on the same tick, when given the parts", async () => {
    // The wiring is the whole risk here: `reconcile` is optional, so a composition that dropped
    // it type-checks, boots, sweeps, and silently never puts a leaked slot back. Asserted on the
    // reconciler being *asked*, which is the one thing only the composition can get wrong.
    const reconcile = new InMemoryCapacityReconciler();

    compose({
      reconcile: { reconciler: reconcile, inventory: new InMemorySandboxManager() },
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await expect.poll(() => reconcile.reclaimCalls(), { timeout: 2000 }).toBeGreaterThan(0);
  });

  it("sweeps both turn allowances on the same tick", async () => {
    // The rate window is rows in Postgres now, so something has to delete the ones that have
    // left it or the table keeps one per visitor forever. Both limiters, because each owns its
    // own tier's rows and a sweep of one says nothing about the other.
    const swept = { rate: 0, freeRate: 0 };
    const counting = (tally: "rate" | "freeRate"): TurnRateLimiter => ({
      check: async () => ({ allowed: true }),
      sweep: async () => {
        swept[tally] += 1;
        return 0;
      },
    });

    compose({
      rateLimits: { rate: counting("rate"), freeRate: counting("freeRate") },
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await expect.poll(() => swept.rate, { timeout: 2000 }).toBeGreaterThan(0);
    expect(swept.freeRate).toBeGreaterThan(0);
  });

  it("auto-settles on the reaper's tick, only under its lock, and a failure costs the tick nothing", async () => {
    let calls = 0;
    const failing = {
      autoSettle: async () => {
        calls += 1;
        throw new Error("settle failed");
      },
    };
    const reconcile = new InMemoryCapacityReconciler();
    compose({
      autoSettle: failing,
      reconcile: { reconciler: reconcile, inventory: new InMemorySandboxManager() },
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });
    await expect.poll(() => calls, { timeout: 2000 }).toBeGreaterThan(0);
    // The idle sweep after it still ran.
    await expect.poll(() => reconcile.reclaimCalls(), { timeout: 2000 }).toBeGreaterThan(0);

    let contended = 0;
    const lock = new InMemorySweepLock();
    expect(await lock.held()).toBe(true);
    compose({
      role: "reaper",
      sweepLock: lock.contender(),
      autoSettle: {
        autoSettle: async () => {
          contended += 1;
          return [];
        },
      },
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(contended).toBe(0);
  });

  it("serialises an open and a turn on one session, leaving the project one sandbox", async () => {
    // The failure this exists to prevent: a page that resumes on arrival while its user types a
    // message asks for both at once, and both create a sandbox when the project has none. Run in
    // parallel they each start one and the project ends up holding two — one of which nobody can
    // find and nobody stops paying for. Both are queued requests now, so the per-session lease
    // serialises them and the second finds the first one's sandbox.
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const projects = new InMemoryProjectStore([
      {
        projectId: PROJECT,
        name: "a thing",
        status: "idle",
        sandboxId: null,
        updatedAt: new Date().toISOString(),
        sessionIds: [SESSION],
      },
    ]);
    const queue = new InMemoryTurnQueue();
    const sandbox = turnableSandbox();
    const events = new InMemoryEventStore();
    const { app } = compose({
      sessions,
      projects,
      queue,
      sandbox,
      events,
      provider: chattyProvider(),
    });

    // Together, from one client, which is the whole point: neither request can see the other's
    // sandbox because at admission there isn't one.
    const [turn, open] = await Promise.all([
      app.request(`/sessions/${SESSION}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "add a dark mode toggle" }),
      }),
      app.request(`/projects/${PROJECT}/open`, { method: "POST" }),
    ]);

    expect(turn.status).toBe(202);
    expect(open.status).toBe(202);
    // Sorted, because which of the two admissions finishes first is not this test's subject —
    // that both were written down as requests rather than run in the request is.
    expect(queue.enqueued.map((request) => request.kind).sort()).toEqual(["resume", "turn"]);

    await expect.poll(() => queue.inFlight, { timeout: 10_000 }).toBe(0);

    // Both really ran, in some order — otherwise "one sandbox" would also be what a resume that
    // was silently dropped looks like. The open announced a preview, and the turn finished.
    const logged = (await events.readFrom(SESSION, 0)).map((event) => event.type);
    expect(logged).toContain("preview.ready");
    expect(logged).toContain("turn.completed");

    const live = await sandbox.list();
    expect(live.ok && live.value).toHaveLength(1);
  });

  it("executes nothing when it is composed as an API", async () => {
    // The whole of what `role: "api"` means. A composition that started its worker anyway would
    // look identical from outside — the turn runs, the chat moves — right up until two pods were
    // running it, so the assertion has to be that nothing here claimed the request.
    const queue = new InMemoryTurnQueue();
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const { app } = compose({
      role: "api",
      queue,
      sessions,
      projects: projectHolding(SESSION),
      sandbox: turnableSandbox(),
    });

    const accepted = await app.request(`/sessions/${SESSION}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "add a dark mode toggle" }),
    });
    expect(accepted.status).toBe(202);

    // Long enough for many poll intervals, so this is "nobody claimed it" rather than "not yet".
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(queue.enqueued).toHaveLength(1);
    // Still waiting for a worker somewhere else, which is exactly what an API pod should leave
    // behind: the request written down, and nothing in this process having touched it.
    expect(queue.inFlight).toBe(1);
  });

  it.each([
    ["worker", 1],
    ["all", 1],
    ["api", 0],
    ["reaper", 0],
  ] as const)("as %s, listens for cancel wake-ups %i time(s)", async (role, expected) => {
    // Only what runs turns has any use for hearing about them. Listening is the cost of one more
    // channel on a socket, so an API pod or a reaper paying it would be paying for nothing.
    const listen = vi.fn(async () => async () => {});
    const composed = compose({ role, cancels: { announce: () => {}, listen } });

    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(expected));
    await composed.worker.stop();
    expect(listen).toHaveBeenCalledTimes(expected);
  });

  it.each([
    ["worker", 1],
    ["all", 1],
    ["api", 0],
    ["reaper", 0],
  ] as const)("as %s, listens for claim wake-ups %i time(s)", async (role, expected) => {
    // A worker given no channel still claims everything, a tenth of a second late, while asking
    // the database ten times a second for ever, so no test of a turn would notice it missing.
    const listen = vi.fn(async () => async () => {});
    const composed = compose({ role, claims: { announce: () => {}, listen, hearing: () => true } });

    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(expected));
    await composed.worker.stop();
    expect(listen).toHaveBeenCalledTimes(expected);
  });

  it("announces a cancel from a pod that does not run the turn", async () => {
    const queue = new InMemoryTurnQueue();
    const announce = vi.fn();
    const { app } = compose({
      role: "api",
      queue,
      sessions: new InMemorySessionStore([{ sessionId: SESSION, projectId: "project-1" }]),
      cancels: { announce, listen: async () => async () => {} },
    });
    const { id } = await enqueueRequest(queue, {
      sessionId: SESSION,
      userId: FAKE_OWNER,
      kind: "turn",
      message: "hello",
      model: "openai/gpt-5-mini",
      billsToUser: false,
    });
    await queue.claim("a-worker-on-another-pod");

    const res = await app.request(`/sessions/${SESSION}/turns/cancel`, { method: "POST" });

    expect(res.status).toBe(202);
    expect(announce).toHaveBeenCalledExactlyOnceWith(id);
  });

  it.each(["api", "worker"] as const)("sweeps nothing when it is composed as %s", async (role) => {
    // The other half of "executes nothing", and now also the other half of "executes everything":
    // the sweeps belong to the reaper alone, because several replicas running the idle sweep would
    // each snapshot and destroy the same project. Same fixture as the sweeping test below, same
    // fast tick — the only difference is the role, so a gate that only covered the worker loop
    // fails here.
    const projectSandboxes = new InMemoryProjectSandboxStore([
      {
        projectId: `idle-project-${role}-role`,
        sandboxId: "sandbox-2",
        sessionIds: ["session-2"],
        lastActiveAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]);

    compose({
      role,
      projectSandboxes,
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(projectSandboxes.get(`idle-project-${role}-role`)?.sandboxId).toBe("sandbox-2");
  });

  it.each(["api", "worker"] as const)("runs no janitor when it is composed as %s", async (role) => {
    // The janitor is on the *other* timer, so the idle-sweep assertion above says nothing about
    // it: a gate that regressed for the janitor alone would leave every replica sweeping the same
    // expired leases and pass every other test in this file.
    const queue = new InMemoryTurnQueue();
    let looks = 0;
    const counting: TurnQueue & SteerQueue = {
      orphanExpired: async (limit) => {
        looks += 1;
        return await queue.orphanExpired(limit);
      },
      // Delegated one by one rather than spread off the instance: these are class methods over
      // private fields, and a spread copies them detached from the `this` they read.
      enqueue: (request) => queue.enqueue(request),
      getStatus: (request) => queue.getStatus(request),
      hasPending: (sessionId) => queue.hasPending(sessionId),
      claim: (owner) => queue.claim(owner),
      renew: (requestId, owner) => queue.renew(requestId, owner),
      settle: (requestId, owner, state) => queue.settle(requestId, owner, state),
      requestCancel: (sessionId) => queue.requestCancel(sessionId),
      anyLeased: (sessionIds) => queue.anyLeased(sessionIds),
      unannouncedOrphans: (limit) => queue.unannouncedOrphans(limit),
      markOrphanAnnounced: (requestId) => queue.markOrphanAnnounced(requestId),
      steer: (request) => queue.steer(request),
      find: (request) => queue.find(request),
      take: (requestId, owner) => queue.take(requestId, owner),
      close: (requestId, owner, disposition) => queue.close(requestId, owner, disposition),
      steersOf: (requestId) => queue.steersOf(requestId),
    };

    compose({
      role,
      queue: counting,
      config: { ...CONFIG, NAP_JANITOR_INTERVAL_SECONDS: 0.01, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(looks).toBe(0);
  });

  it("sweeps when it is composed as a reaper, and serves and claims nothing", async () => {
    const projectSandboxes = new InMemoryProjectSandboxStore([
      {
        projectId: "idle-project-reaper-role",
        sandboxId: "sandbox-3",
        sessionIds: [SESSION],
        lastActiveAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]);
    const queue = new InMemoryTurnQueue();
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const { app } = compose({
      role: "reaper",
      queue,
      sessions,
      projects: projectHolding(SESSION),
      projectSandboxes,
      sandbox: turnableSandbox(),
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await expect
      .poll(() => projectSandboxes.get("idle-project-reaper-role")?.sandboxId, { timeout: 2000 })
      .toBeNull();

    // And it is not quietly a worker as well: a request admitted through the app it built sits
    // there, because this process claims nothing.
    const accepted = await app.request(`/sessions/${SESSION}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "add a dark mode toggle" }),
    });
    expect(accepted.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(queue.inFlight).toBe(1);
  });

  it("keeps warm a project a socket on another process says somebody is looking at", async () => {
    // The two halves of the fix live in different processes: the API pod holding the socket
    // records the viewer, and the reaper reads it. What they share is the store, which in a
    // deployment is Postgres; here it is one fake handed to both compositions.
    const sandbox = turnableSandbox();
    const created = await sandbox.create(PROJECT);
    if (!created.ok) throw new Error("could not create a sandbox");
    const projectSandboxes = new InMemoryProjectSandboxStore([
      {
        projectId: PROJECT,
        sandboxId: created.value.id,
        sessionIds: [SESSION],
        // Past the idle limit and inside the cap: only a viewer can keep it now.
        lastActiveAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      },
    ]);
    const sockets: WSEvents[] = [];
    const api = compose({
      role: "api",
      sessions: new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]),
      projectSandboxes,
      sandbox,
      upgradeWebSocket: async (_c: unknown, events: WSEvents) => {
        sockets.push(events);
        return new Response(null);
      },
    });
    await api.app.request(`/ws?sessionId=${SESSION}`);
    const socket = new WSContext({ send: () => {}, close: () => {}, readyState: 1 });
    sockets[0]?.onOpen?.(new Event("open"), socket);
    sockets[0]?.onMessage?.(new MessageEvent("message", { data: '{"type":"viewing"}' }), socket);

    compose({
      role: "reaper",
      projectSandboxes,
      sandbox,
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    // The provider's deadline pushed out to the sandbox's lifetime, and the project still holding it.
    await expect
      .poll(() => sandbox.timeoutOf(created.value.id), { timeout: 2000 })
      .toBe(CONFIG.NAP_SANDBOX_TTL_MINUTES * 60 * 1000);
    expect(projectSandboxes.get(PROJECT)?.sandboxId).toBe(created.value.id);
  });

  it("announces a swept project's stopped preview on the bus the sockets are on", async () => {
    // The reaper is a process of its own now, so the tabs open on the project it just put away are
    // all on other pods: the announcement has to go through the bus rather than be assumed local.
    // That the bus crosses processes is `PostgresNotifyEventBus`'s own claim; what is asserted here
    // is that the sweep publishes to the one it was handed at all.
    const bus = new InMemoryEventBus();
    const heard: string[] = [];
    const unsubscribe = bus.subscribe(SESSION, (event) => {
      heard.push(event.type);
    });

    compose({
      role: "reaper",
      bus,
      sandbox: turnableSandbox(),
      projectSandboxes: new InMemoryProjectSandboxStore([
        {
          projectId: "announcing-project",
          sandboxId: "sandbox-5",
          sessionIds: [SESSION],
          lastActiveAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        },
      ]),
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await expect.poll(() => heard, { timeout: 2000 }).toContain("preview.stopped");
    unsubscribe();
  });

  it("lets exactly one of two reapers sweep", async () => {
    // What `replicas: 1` cannot promise on its own: a rolling update runs the new reaper while the
    // old one is still going, and two sweeps would tear the same project down twice — the second
    // against a sandbox that is already gone.
    const lock = new InMemorySweepLock();
    const projectSandboxes = new InMemoryProjectSandboxStore([
      {
        projectId: "contended-project",
        sandboxId: "sandbox-4",
        sessionIds: ["session-4"],
        lastActiveAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]);

    // Counted through the rate-limit sweep, which runs at the top of every tick that gets past the
    // lock: asserting on the teardown instead would prove nothing, since the project the loser
    // would have swept is already put away by the time it looks.
    const ticks = [0, 0];
    const ticking = (which: number): TurnRateLimiter => ({
      check: async () => ({ allowed: true }),
      sweep: async () => {
        ticks[which] = (ticks[which] ?? 0) + 1;
        return 0;
      },
    });

    const shared = {
      role: "reaper" as const,
      projectSandboxes,
      sandbox: turnableSandbox(),
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    };
    compose({
      ...shared,
      sweepLock: lock,
      rateLimits: { rate: ticking(0), freeRate: ticking(0) },
    });
    compose({
      ...shared,
      sweepLock: lock.contender(),
      rateLimits: { rate: ticking(1), freeRate: ticking(1) },
    });

    // The one holding the lock does the work, including the teardown.
    await expect
      .poll(() => projectSandboxes.get("contended-project")?.sandboxId, { timeout: 2000 })
      .toBeNull();
    // Many ticks later the other one has still done nothing at all.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ticks.filter((count) => count === 0)).toHaveLength(1);
    expect(Math.max(...ticks)).toBeGreaterThan(1);
  });

  it("refuses to close a project whose session holds a lease", async () => {
    // Cluster-wide, and that is the point: nothing in *this* composition is running the turn — the
    // lease was taken by a worker that exists only as a name in the queue.
    const queue = new InMemoryTurnQueue();
    const projects = projectHolding(SESSION);
    const { app } = compose({
      role: "api",
      queue,
      projects,
      sessions: new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]),
    });

    await queue.enqueue({
      id: crypto.randomUUID(),
      sessionId: SESSION,
      userId: FAKE_OWNER,
      kind: "turn",
      message: "add a dark mode toggle",
      model: CONFIG.NAP_FREE_MODEL ?? "",
      billsToUser: false,
    });
    await queue.claim("a-worker-on-another-pod");

    expect((await app.request(`/projects/${PROJECT}/close`, { method: "POST" })).status).toBe(409);
    expect((await app.request(`/projects/${PROJECT}`, { method: "DELETE" })).status).toBe(409);
    // And the project is still there to be closed later, rather than half torn down.
    expect(await projects.list(FAKE_OWNER)).toHaveLength(1);
  });

  it("runs a turn the API admitted, composed as a worker beside it", async () => {
    // The two halves against one queue, which is the arrangement a deployment has: the API pod
    // writes the request down and answers 202, and a process that serves nothing picks it up.
    // Anything that quietly required the two to be the same process fails here and nowhere else.
    const queue = new InMemoryTurnQueue();
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const events = new InMemoryEventStore();
    const shared = {
      queue,
      sessions,
      events,
      projects: projectHolding(SESSION),
      sandbox: turnableSandbox(),
    };

    const { app } = compose({ ...shared, role: "api" });
    compose({ ...shared, role: "worker", provider: chattyProvider() });

    const accepted = await app.request(`/sessions/${SESSION}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "add a dark mode toggle" }),
    });
    expect(accepted.status).toBe(202);

    await expect.poll(() => queue.inFlight, { timeout: 10_000 }).toBe(0);
    const logged = (await events.readFrom(SESSION, 0)).map((event) => event.type);
    expect(logged).toContain("turn.completed");
  });

  it("carries the person's line and effort from the turn request to the model's request body", async () => {
    // Every link between the route and the vendor — route, queue row, worker, runtime, agent,
    // provider — has to pass effort on; dropping it anywhere still type-checks, and the turn
    // quietly runs at the default. Only the body that would go to OpenRouter shows it arrived.
    const queue = new InMemoryTurnQueue();
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const userKeys = new InMemoryUserKeyStore();
    const key = encryptionKeyFrom(SECRET);
    await userKeys.put({
      userId: FAKE_OWNER,
      platform: "openrouter",
      ...seal("sk-or-theirs", key),
      hint: "sk-or-…heirs",
    });
    const bodies: Parameters<AnthropicClient["messages"]["stream"]>[0][] = [];
    const recording: AnthropicClient = {
      messages: {
        stream(body) {
          bodies.push(body);
          return {
            on: () => {},
            finalMessage: async () =>
              ({
                content: [{ type: "text", text: "Done.", citations: null }],
                stop_reason: "end_turn",
                usage: { input_tokens: 10, output_tokens: 2 },
              }) as AnthropicMessage,
          };
        },
      },
    };
    const shared = {
      queue,
      sessions,
      userKeys,
      encryptionKey: key,
      projects: projectHolding(SESSION),
      sandbox: turnableSandbox(),
    };
    const { app } = compose({ ...shared, role: "api" });
    compose({
      ...shared,
      role: "worker",
      provider: new ClaudeProvider({ client: recording, createClient: () => recording }),
    });

    const accepted = await app.request(`/sessions/${SESSION}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "add a dark mode toggle", model: "opus", effort: "max" }),
    });
    expect(accepted.status).toBe(202);
    await expect.poll(() => queue.inFlight, { timeout: 10_000 }).toBe(0);

    const step = bodies.find((body) => body.tools !== undefined && body.tools.length > 0);
    // The committed snapshot's Opus, which is what a composition with no catalog fetch runs.
    expect(step?.model).toBe("anthropic/claude-opus-5.5");
    expect(step?.output_config).toEqual({ effort: "max" });
  });

  it("refreshes the model catalog only where turns are admitted", async () => {
    const fetchCatalog = vi.fn(async () => ({ data: [] }));
    compose({ role: "worker", fetchCatalog });
    const reaper = compose({ role: "reaper", fetchCatalog });
    stopping.push(reaper.catalog);
    await vi.waitFor(() => expect(fetchCatalog).toHaveBeenCalledTimes(0));
    const api = compose({ role: "api", fetchCatalog });
    stopping.push(api.catalog);
    await vi.waitFor(() => expect(fetchCatalog).toHaveBeenCalledTimes(1));
  });

  it("never asks OpenRouter for the catalog when the deployment names its own model host", async () => {
    const fetchCatalog = vi.fn(async () => ({ data: [] }));
    const api = compose({
      role: "api",
      fetchCatalog,
      config: {
        ...CONFIG,
        NAP_MODEL_BASE_URL: ModelBaseUrlSchema.parse("http://localhost:11434"),
      },
    });
    stopping.push(api.catalog);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCatalog).not.toHaveBeenCalled();
  });

  it("fails, rather than runs, a queued turn nobody pays for when no free model is named", async () => {
    // A row admitted before this deployment stopped paying for anyone, claimed after: running it
    // would spend the deployment's key and sandbox time on somebody with no key of their own.
    const queue = new InMemoryTurnQueue();
    const sessions = new InMemorySessionStore([{ sessionId: SESSION, projectId: PROJECT }]);
    const events = new InMemoryEventStore();
    const { NAP_FREE_MODEL: _paid, ...untiered } = CONFIG;
    compose({
      queue,
      sessions,
      events,
      projects: projectHolding(SESSION),
      sandbox: turnableSandbox(),
      role: "worker",
      provider: chattyProvider(),
      config: untiered,
    });
    const id = crypto.randomUUID();
    await queue.enqueue({
      id,
      sessionId: SESSION,
      userId: FAKE_OWNER,
      kind: "turn",
      message: "add a dark mode toggle",
      model: "openai/gpt-5.6-luna",
      billsToUser: false,
    });

    await expect.poll(() => queue.stateOf(id), { timeout: 10_000 }).toBe("failed");
    const logged = (await events.readFrom(SESSION, 0)).map((event) => event.type);
    expect(logged).not.toContain("turn.started");
  });

  describe("the thumbnail lane", () => {
    /** Several projects that each finish a committing turn, with their pictures left waiting. */
    async function finished(projects: number, config: Partial<NapDeps["config"]>) {
      const capture = new GatedPageCapture();
      const ids = Array.from({ length: projects }, () => ({
        sessionId: crypto.randomUUID(),
        projectId: crypto.randomUUID(),
      }));
      const composed = compose({
        // An API role, so these turns are driven here rather than by a claim loop racing them.
        role: "api",
        capture,
        sessions: new InMemorySessionStore(ids),
        sandbox: turnableSandbox().script(COMMIT_COMMAND, committed("0".repeat(40))),
        provider: new ScriptedLLMProvider(
          ids.map(() => [{ text: "Done." }, { stopReason: "end_turn" }]),
        ),
        config: { ...CONFIG, ...config },
      });
      for (const { sessionId } of ids) {
        const outcome = await composed.runtime.runTurn({
          sessionId,
          turnId: crypto.randomUUID(),
          message: "add a dark mode toggle",
        });
        expect(outcome).toMatchObject({ ok: true, commitSha: expect.any(String) });
      }
      return { capture, composed };
    }

    it.each([1, 3])("opens only as many browsers as NAP_CAPTURE_CONCURRENCY=%i", async (limit) => {
      const { capture, composed } = await finished(5, { NAP_CAPTURE_CONCURRENCY: limit });

      await expect.poll(() => capture.waiting).toBe(limit);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(capture.waiting).toBe(limit);

      // Stopped before the release, or the lane would start the queued shots and leave them open.
      const stopping = composed.worker.stop();
      capture.releaseAll();
      await stopping;
    });

    it("keeps no more waiting than the worker can finish at once", async () => {
      const { capture, composed } = await finished(5, {
        NAP_CAPTURE_CONCURRENCY: 1,
        NAP_WORKER_CONCURRENCY: 2,
      });

      // One in flight, two in line, and the other two refused.
      for (let photographed = 1; photographed <= 3; photographed += 1) {
        await expect.poll(() => capture.requests.length).toBe(photographed);
        capture.release();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(capture.requests).toHaveLength(3);
      expect(capture.waiting).toBe(0);
      await composed.worker.stop();
    });

    it("is stopped by stopping the worker, which is what a shutdown calls", async () => {
      const { capture, composed } = await finished(3, { NAP_CAPTURE_CONCURRENCY: 1 });
      await expect.poll(() => capture.waiting).toBe(1);

      const stopping = composed.worker.stop();
      capture.releaseAll();
      await stopping;
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The one in flight was let finish, and the two in line were never launched.
      expect(capture.requests).toHaveLength(1);
    });
  });

  it("sweeps a project nobody is using", async () => {
    const projectSandboxes = new InMemoryProjectSandboxStore([
      {
        projectId: "idle-project",
        sandboxId: "sandbox-1",
        sessionIds: ["session-1"],
        lastActiveAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]);

    compose({
      projectSandboxes,
      // Fast enough that the test does not wait a minute for the first tick, which is the one
      // thing about the reaper this cannot take from the config.
      config: { ...CONFIG, NAP_REAP_INTERVAL_SECONDS: 0.01 },
    });

    await expect
      .poll(() => projectSandboxes.get("idle-project")?.sandboxId, { timeout: 2000 })
      .toBeNull();
  });
});

describe("the GitHub sweep", () => {
  /** Every tick that gets past the role, the App and the lock starts by reading the inbox. */
  class CountingGitHubStore extends InMemoryGitHubStore {
    claims = 0;
    override async claimDelivery() {
      this.claims += 1;
      return await super.claimDelivery();
    }
  }
  // Never reached: an empty inbox and no jobs ask GitHub nothing.
  const configured = new GitHubApp(
    {
      appId: 1,
      slug: "nap-test",
      clientId: "client",
      clientSecret: "secret",
      privateKey: "unused",
      webhookSecret: "a-webhook-secret-long-enough",
      apiUrl: "https://api.example",
      webOrigin: "https://web.example",
    },
    async () => {
      throw new Error("The sweep was not expected to call GitHub");
    },
  );

  /**
   * Ticks counted over two of the sweep's 15-second intervals. Only intervals are faked: the
   * worker's claiming loop polls on timeouts, and the reaper's and janitor's own intervals are a
   * minute, so nothing else here fires.
   */
  async function ticks(overrides: Partial<NapDeps>, store = new CountingGitHubStore()) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const composed = compose({ github: { store, app: configured }, ...overrides });
      await vi.advanceTimersByTimeAsync(30_000);
      composed.github.stop();
      composed.reaper.stop();
      composed.janitor.stop();
      return store.claims;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    ["reaper", 2],
    ["all", 2],
    ["api", 0],
    ["worker", 0],
  ] as const)("composed as %s, ticks %i times", async (role, expected) => {
    // Several processes reading one inbox would race each other's leases, and an API or worker
    // pod is many replicas: the sweep belongs where the idle sweep is.
    expect(await ticks({ role })).toBe(expected);
  });

  it("reads no inbox without a configured App", async () => {
    // Held twice over — the schedule is never started, and a tick returns before the inbox — so
    // removing either one alone leaves this green. It pins the outcome, not which of them gives it.
    const store = new CountingGitHubStore();
    expect(await ticks({ role: "reaper", github: { store, app: null } }, store)).toBe(0);
  });

  it("asks the sweep lock before every tick", async () => {
    // A rolling update runs two reapers for a few seconds; only the lock holder may read the inbox.
    const lock = new InMemorySweepLock();
    expect(await lock.held()).toBe(true);
    expect(await ticks({ role: "reaper", sweepLock: lock.contender() })).toBe(0);
  });

  it("logs the error that interrupted a tick", async () => {
    const lines: string[] = [];
    class FailingGitHubStore extends CountingGitHubStore {
      override async claimDelivery(): Promise<never> {
        this.claims += 1;
        throw new Error("inbox unreachable");
      }
    }
    await ticks(
      {
        role: "reaper",
        logger: createLogger({ level: "warn" }, { write: (line) => lines.push(line) }),
      },
      new FailingGitHubStore(),
    );
    expect(lines.join("")).toContain("inbox unreachable");
  });
});

it("wires an optional desktop into real computer turns and private screenshot storage", async () => {
  const sessions = new InMemorySessionStore([
    { sessionId: "00000000-0000-4000-8000-000000000009", projectId: PROJECT },
  ]);
  const objects = new InMemoryObjectStore();
  const desktop = new FakeSandboxDesktop({
    bytes: new Uint8Array([255, 216, 255, 217]),
    width: 1024,
    height: 768,
  });
  const sandbox = new InMemorySandboxManager({ defaultExec: () => ({ exitCode: 0, stdout: "" }) });
  const events = new InMemoryEventStore();
  const nap = compose({
    sessions,
    sandbox,
    objects,
    events,
    desktop: desktop.transport,
    provider: new ScriptedLLMProvider([
      [
        {
          toolCalls: [
            { id: "screen", name: "computer", input: { actions: [{ action: "screenshot" }] } },
          ],
        },
        { text: "" },
      ],
    ]),
  });
  await nap.runtime.runTurn({
    sessionId: "00000000-0000-4000-8000-000000000009",
    turnId: crypto.randomUUID(),
    message: "Look at the app",
    model: "anthropic/claude-sonnet-5",
  });
  expect(desktop.screenshots).toHaveLength(1);
  const screenshot = (await events.readFrom("00000000-0000-4000-8000-000000000009", 0)).find(
    (event) => event.type === "computer.screenshot",
  );
  expect(screenshot).toBeDefined();
  if (screenshot?.type === "computer.screenshot")
    expect((await objects.get(screenshot.payload.key)).ok).toBe(true);
});

it("composes private desktop transport and guarded owner input", async () => {
  const sandbox = turnableSandbox();
  const created = await sandbox.create(PROJECT);
  if (!created.ok) throw new Error("sandbox");
  const desktop = new FakeSandboxDesktop({ bytes: new Uint8Array([1]), width: 1024, height: 768 });
  const nap = compose({
    role: "api",
    sandbox,
    desktop: desktop.transport,
    sessions: new InMemorySessionStore([
      { sessionId: SESSION, projectId: PROJECT, userId: FAKE_OWNER, sandboxId: created.value.id },
    ]),
    computerAccess: {
      secret: "test-control-secret",
      access: computerStore(created.value.id),
    },
  });
  const stream = await nap.app.request(`/sessions/${SESSION}/computer/stream`);
  expect(stream.status).toBe(200);
  expect(stream.headers.get("cache-control")).toBe("private, no-store");
  const grant = await nap.app.request(`/sessions/${SESSION}/computer/control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const parsed = ComputerControlGrantSchema.parse(await grant.json());
  const input = await nap.app.request(`/sessions/${SESSION}/computer/input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant: parsed.grant,
      actions: [{ action: "left_click", coordinate: [3, 4] }],
    }),
  });
  expect(input.status).toBe(200);
  expect(desktop.actions).toEqual([
    { sandboxId: created.value.id, action: { action: "left_click", coordinate: [3, 4] } },
  ]);
});
it("composes abandoning so the abandon is written into the project's sessions", async () => {
  let clock = Date.now() - ABANDON_AFTER_MS - 60_000;
  const access = new InMemoryProjectComputerAccess(undefined, () => clock);
  access.setProject({
    projectId: PROJECT,
    userId: FAKE_OWNER,
    sessionIds: [SESSION],
    sandboxId: "box",
  });
  const state = await access.read({ projectId: PROJECT, userId: FAKE_OWNER });
  if (!state.ok) throw new Error("project");
  const scope = { projectId: PROJECT, sandboxId: "box", scopeId: crypto.randomUUID() };
  await access.reserve({
    ...scope,
    actor: {
      kind: "owner",
      binding: {
        ...scope,
        sessionId: SESSION,
        userId: FAKE_OWNER,
        revision: state.value.revision,
        expiresAt: clock + 60_000,
      },
    },
  });
  await access.markRecovering(scope);
  clock = Date.now();
  const desktop = new FakeSandboxDesktop({ bytes: new Uint8Array([1]), width: 1024, height: 768 });
  desktop.failWith({ code: "unavailable", message: "gone" });
  const events = new InMemoryEventStore();
  const nap = compose({
    role: "api",
    desktop: desktop.transport,
    events,
    projects: projectHolding(SESSION),
    sessions: new InMemorySessionStore([
      { sessionId: SESSION, projectId: PROJECT, userId: FAKE_OWNER, sandboxId: "box" },
    ]),
    computerAccess: { secret: "test-control-secret", access },
  });
  const abandoned = await nap.app.request(`/sessions/${SESSION}/computer/abandon`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(await abandoned.json()).toEqual({ outcome: "abandoned" });
  expect(await events.readFrom(SESSION, 0)).toMatchObject([
    { type: "system.notice", payload: { level: "warning", text: ABANDONED_COMPUTER_NOTICE } },
    { type: "preview.stopped" },
  ]);
});
it("composes the owner recording media route with the same durable event store", async () => {
  const events = new InMemoryEventStore();
  const objects = new InMemoryObjectStore();
  const turnId = "72a3e710-65bf-420e-8cea-d4aa8e0b2f7d";
  const key = `computer/${PROJECT}/${SESSION}/${turnId}/recording.mp4`;
  await objects.put(key, new Uint8Array([1, 2, 3]));
  const base = { sessionId: SESSION, turnId, createdAt: "2026-10-24T00:00:00Z" };
  await events.append({
    ...base,
    type: "test.started",
    payload: { jobId: turnId, commitSha: "abc", objective: "Save a note" },
  });
  await events.append({
    ...base,
    type: "test.recording",
    payload: {
      recording: {
        state: "available",
        key,
        durationMs: 1000,
        width: 1024,
        height: 768,
        interrupted: false,
      },
    },
  });
  const nap = compose({
    role: "api",
    events,
    objects,
    sessions: new InMemorySessionStore([
      { sessionId: SESSION, projectId: PROJECT, userId: FAKE_OWNER },
    ]),
  });
  const response = await nap.app.request(`/sessions/${SESSION}/tests/${turnId}/recording`);
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
});

it.each([
  { marker: '{"previewPort":3000}', expectedStatus: 200, expectedUrl: "http://localhost:3000" },
  { marker: '{"previewPort":null}', expectedStatus: 503, expectedUrl: undefined },
  { marker: '{"previewPort":"3000"}', expectedStatus: 503, expectedUrl: undefined },
  { marker: "invalid JSON", expectedStatus: 503, expectedUrl: undefined },
  { marker: "read failure", expectedStatus: 503, expectedUrl: undefined },
  { marker: "absent", expectedStatus: 200, expectedUrl: "http://localhost:4000" },
])(
  "opens the owner stream from running preview marker $marker instead of future settings",
  async ({ marker, expectedStatus, expectedUrl }) => {
    const sandbox = turnableSandbox();
    const created = await sandbox.create(PROJECT);
    if (!created.ok) throw new Error(created.error.message);
    if (marker === "read failure") {
      const readFile = sandbox.readFile.bind(sandbox);
      vi.spyOn(sandbox, "readFile").mockImplementation(async (id, path) =>
        path === "/tmp/nap-repository-preview.json"
          ? { ok: false, error: { code: "unavailable", message: "Cannot read running preview" } }
          : readFile(id, path),
      );
    } else if (marker !== "absent") {
      await sandbox.writeFile(created.value.id, "/tmp/nap-repository-preview.json", marker);
    }
    const store = new InMemoryGitHubStore().putRepository({
      projectId: PROJECT,
      sessionId: SESSION,
      userId: FAKE_OWNER,
      installationId: 99,
      repository: { id: 101, fullName: "owner/app", defaultBranch: "main", private: true },
      baseBranch: "main",
      autoPublish: false,
      environment: { setupCommand: null, devCommand: "bun run dev --port 4000", previewPort: 4000 },
    });
    const desktop = new FakeSandboxDesktop({
      bytes: new Uint8Array([1]),
      width: 1024,
      height: 768,
    });
    const start = vi.spyOn(desktop, "start");
    const credentials = vi.spyOn(desktop, "streamCredentials");
    const nap = compose({
      role: "api",
      sandbox,
      desktop: desktop.transport,
      github: { store, app: null },
      sessions: new InMemorySessionStore([
        { sessionId: SESSION, projectId: PROJECT, userId: FAKE_OWNER, sandboxId: created.value.id },
      ]),
      computerAccess: {
        secret: "test-control-secret",
        access: new (class extends InMemoryProjectComputerAccess {
          override async read(): Promise<never> {
            throw new Error("Stream must not request writable control");
          }
        })(),
      },
    });
    const response = await nap.app.request(`/sessions/${SESSION}/computer/stream`);
    expect(response.status).toBe(expectedStatus);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    if (expectedUrl === undefined) {
      expect(start).not.toHaveBeenCalled();
      expect(credentials).not.toHaveBeenCalled();
    } else {
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sandboxId: created.value.id, devServerUrl: expectedUrl }),
      );
      expect(credentials).toHaveBeenCalledOnce();
    }
  },
);
