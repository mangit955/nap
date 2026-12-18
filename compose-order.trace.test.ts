// Scratch proof, never committed: records what composeNap constructs, starts and stops, in order,
// for every role, with every collaborator mocked, and writes it to $TRACE_OUT.
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const log: string[] = [];
const ids = new Map<object, string>();
let next = 0;

function shape(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (typeof value === "function") return "fn";
  if (value === null || typeof value !== "object") return value;
  if (ids.has(value)) return ids.get(value);
  const dep = (value as { "@dep"?: string })["@dep"];
  if (dep !== undefined) return `dep:${dep}`;
  if (Array.isArray(value)) return value.map((v) => shape(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, depth + 1)]));
}

function fake(name: string) {
  return class {
    constructor(options: unknown) {
      const id = `inst:${name}#${next++}`;
      ids.set(this, id);
      log.push(`new ${name} ${JSON.stringify(shape(options))}`);
    }
    stop = async () => {
      log.push(`stop ${name}`);
    };
    recover = () => undefined;
    tick = async () => undefined;
    publishQueued = async () => undefined;
  };
}

vi.mock("@nap/agent/agent-service", () => ({ NapAgentService: fake("NapAgentService") }));
vi.mock("@nap/agent/reviewer", () => ({ NapReviewer: fake("NapReviewer") }));
vi.mock("@nap/context/context-engine", () => ({ NapContextEngine: fake("NapContextEngine") }));
vi.mock("@nap/context/noop-memory-provider", () => ({
  NoopMemoryProvider: fake("NoopMemoryProvider"),
}));
vi.mock("@nap/runtime/project-computer", () => ({ ProjectComputer: fake("ProjectComputer") }));
vi.mock("@nap/runtime/single-agent-runtime", () => ({
  SingleAgentRuntime: fake("SingleAgentRuntime"),
}));
vi.mock("@nap/runtime/thumbnail-lane", () => ({ ThumbnailLane: fake("ThumbnailLane") }));
vi.mock("./github/integration.ts", () => ({ GitHubIntegration: fake("GitHubIntegration") }));
vi.mock("./github/git-broker.ts", () => ({ ServerGitBroker: fake("ServerGitBroker") }));
vi.mock("./projects/session-titler.ts", () => ({ SessionTitler: fake("SessionTitler") }));
vi.mock("./turns/registry.ts", () => ({ TurnRegistry: fake("TurnRegistry") }));
vi.mock("./metrics.ts", () => ({
  createMetrics: () => {
    log.push("createMetrics");
    const metrics = {};
    ids.set(metrics, "inst:metrics");
    return metrics;
  },
}));
vi.mock("./models/model-catalog.ts", () => ({
  composeModels: (options: unknown) => {
    log.push(`composeModels ${JSON.stringify(shape(options))}`);
    const catalog = { isNew: () => false };
    const policy = {};
    ids.set(catalog, "inst:catalog");
    ids.set(policy, "inst:policy");
    return { catalog, policy, refresh: { stop: () => log.push("stop catalog") } };
  },
}));
vi.mock("./ws/session-list-hub.ts", () => ({
  createSessionListHub: (channel: unknown) => {
    log.push(`createSessionListHub ${JSON.stringify(shape(channel))}`);
    const hub = {};
    ids.set(hub, "inst:sessionListHub");
    return hub;
  },
}));
vi.mock("./app.ts", () => ({
  createApp: (deps: unknown) => {
    log.push(`createApp ${JSON.stringify(shape(deps))}`);
    return {};
  },
}));
vi.mock("@nap/runtime/sweep-schedule", () => ({
  startSweeping: (options: { intervalMs: number; holdProcessOpen: boolean }) => {
    log.push(`startSweeping every ${options.intervalMs}ms hold=${options.holdProcessOpen}`);
    return { stop: () => log.push(`stop sweep ${options.intervalMs}ms`) };
  },
}));
vi.mock("@nap/runtime/turn-worker", () => ({
  startTurnWorker: (options: unknown) => {
    log.push(`startTurnWorker ${JSON.stringify(shape(options))}`);
    return { stop: async () => log.push("stop turn worker") };
  },
}));

const { composeNap } = await import("./compose.ts");

const config = {
  NAP_WEB_ORIGIN: "http://web",
  NAP_FALLBACK_MODEL: "fallback",
  NAP_SUBAGENT_MODEL: "subagent",
  NAP_FREE_MODEL: "free",
  NAP_MAX_STEPS: 11,
  NAP_CONTEXT_BUDGET_TOKENS: 12,
  NAP_MAX_SANDBOXES_PER_USER: 13,
  NAP_FREE_MAX_SANDBOXES_PER_USER: 14,
  NAP_MAX_SANDBOXES_TOTAL: 15,
  NAP_SANDBOX_TTL_MINUTES: 16,
  NAP_WORKER_CONCURRENCY: 17,
  NAP_WORKER_FALLBACK_POLL_SECONDS: 18,
  NAP_DRAIN_TIMEOUT_SECONDS: 19,
  NAP_CAPTURE_CONCURRENCY: 20,
  NAP_REAP_IDLE_MINUTES: 21,
  NAP_VIEWER_KEEP_WARM_MINUTES: 22,
  NAP_REAP_INTERVAL_SECONDS: 23,
  NAP_JANITOR_INTERVAL_SECONDS: 24,
};

const dep = (name: string) => ({ "@dep": name });
const REQUIRED = [
  "logger",
  "sessions",
  "projects",
  "projectSandboxes",
  "capacity",
  "queue",
  "snapshots",
  "userKeys",
  "events",
  "bus",
  "sandbox",
  "objects",
  "provider",
  "encryptionKey",
  "verifyKey",
  "createProject",
  "upgradeWebSocket",
];
const OPTIONAL = [
  "sessionStarts",
  "sessionNavigation",
  "autoSettle",
  "titles",
  "fetchCatalog",
  "reconcile",
  "sweepLock",
  "desktop",
  "recordings",
  "capture",
  "auth",
  "authenticate",
  "health",
  "readiness",
  "onClaimTick",
  "cancels",
  "claims",
  "sessionList",
];

function deps(role: string | undefined, full: boolean) {
  const out: Record<string, unknown> = {
    config,
    rateLimits: { rate: dep("rate"), freeRate: dep("freeRate") },
  };
  if (role !== undefined) out.role = role;
  for (const name of REQUIRED) out[name] = dep(name);
  for (const name of ["cancels", "claims", "sessionList"]) out[name] = null;
  if (full) {
    for (const name of OPTIONAL) out[name] = dep(name);
    out.auth = { getUser: dep("auth.getUser"), streamTickets: dep("auth.streamTickets") };
    out.computerAccess = {
      access: dep("computerAccess.access"),
      secret: dep("computerAccess.secret"),
    };
    out.github = { store: dep("github.store"), app: dep("github.app") };
  }
  return out;
}

it("records the composition", async () => {
  const out: string[] = [];
  for (const role of [undefined, "all", "api", "worker", "reaper"])
    for (const full of [false, true]) {
      log.length = 0;
      // biome-ignore lint/suspicious/noExplicitAny: scratch proof with sentinel deps
      const composed = composeNap(deps(role, full) as any);
      log.push("-- stopping in boot's order");
      composed.reaper.stop();
      composed.github.stop();
      composed.catalog.stop();
      composed.janitor.stop();
      await composed.worker.stop();
      log.push(`returned keys ${Object.keys(composed).join(",")}`);
      out.push(`### role=${role ?? "(default)"} optional=${full ? "all" : "none"}`, ...log, "");
    }
  writeFileSync(process.env.TRACE_OUT ?? "/dev/null", out.join("\n"));
  expect(out.length).toBeGreaterThan(0);
});
