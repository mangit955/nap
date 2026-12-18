/**
 * What `composeNap` is given and what it gives back: its settings, its role, its dependencies and
 * the composed pieces. Apart from the wiring in `compose.ts` so the contract can be read on its own;
 * `compose.ts` re-exports every type here, so importers keep its path.
 */

import type { SingleAgentRuntime } from "@nap/runtime/single-agent-runtime";
import type { TurnWorker } from "@nap/runtime/turn-worker";
import type { Logger } from "@nap/shared/logging";
import type { CancelChannel } from "@nap/shared/ports/cancel-channel";
import type { CapacityReconciler } from "@nap/shared/ports/capacity-reconciler";
import type { ClaimChannel } from "@nap/shared/ports/claim-channel";
import type { DesktopInputTransport } from "@nap/shared/ports/desktop-input-transport";
import type { EventBus } from "@nap/shared/ports/event-bus";
import type { EventStore } from "@nap/shared/ports/event-store";
import type { GitHubStore } from "@nap/shared/ports/github-store";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import type { ObjectStore } from "@nap/shared/ports/object-store";
import type { PageCapture } from "@nap/shared/ports/page-capture";
import type { ProjectSandboxStore } from "@nap/shared/ports/project-sandbox-store";
import type { ProjectStore } from "@nap/shared/ports/project-store";
import type { ProjectTitleStore } from "@nap/shared/ports/project-title-store";
import type { SandboxCapacity } from "@nap/shared/ports/sandbox-capacity";
import type { SandboxInventory } from "@nap/shared/ports/sandbox-inventory";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type { SandboxRecordings } from "@nap/shared/ports/sandbox-recordings";
import type { SessionListChannel } from "@nap/shared/ports/session-list-channel";
import type {
  SessionAutoSettler,
  SessionNavigationStore,
} from "@nap/shared/ports/session-navigation-store";
import type { SessionStartStore } from "@nap/shared/ports/session-start-store";
import type { SessionStore } from "@nap/shared/ports/session-store";
import type { SnapshotStore } from "@nap/shared/ports/snapshot-store";
import type { SteerQueue } from "@nap/shared/ports/steer-queue";
import type { SweepLock } from "@nap/shared/ports/sweep-lock";
import type { TurnQueue } from "@nap/shared/ports/turn-queue";
import type { TurnRateLimiter } from "@nap/shared/ports/turn-rate-limit";
import type { UserKeyStore } from "@nap/shared/ports/user-key-store";
import type { Hono } from "hono";
import type { VerifyKey } from "./account/routes.ts";
import type { EncryptionKey } from "./account/secret-box.ts";
import type { UpgradeWebSocket } from "./app.ts";
import type { Authenticate, AuthInstance } from "./auth/auth.ts";
import type { AuthVariables } from "./auth/require-user.ts";
import type { ComputerAccessDeps } from "./computer/access.ts";
import type { Env } from "./env.ts";
import type { GitHubApp } from "./github/app.ts";
import type { GitBroker } from "./github/git-broker.ts";
import type { HealthProbe } from "./health.ts";
import type { Metrics } from "./metrics.ts";
import type { CreatedProject } from "./projects/routes.ts";
import type { TurnRegistry } from "./turns/registry.ts";

/**
 * The settings the composition reads, and nothing else.
 *
 * A `Pick` of `Env` rather than a type of its own, so boot passes `env` straight through with no
 * mapping to keep in step — while a caller with no environment at all (a test, a local fixture)
 * writes an object literal and is not asked for a database URL or a bucket it will never use.
 */
export type NapConfig = Pick<
  Env,
  | "NAP_WEB_ORIGIN"
  | "NAP_FALLBACK_MODEL"
  | "NAP_SUBAGENT_MODEL"
  | "NAP_FREE_MODEL"
  | "NAP_MAX_STEPS"
  | "NAP_CONTEXT_BUDGET_TOKENS"
  | "NAP_MAX_SANDBOXES_PER_USER"
  | "NAP_FREE_MAX_SANDBOXES_PER_USER"
  | "NAP_MAX_SANDBOXES_TOTAL"
  | "NAP_SANDBOX_TTL_MINUTES"
  | "NAP_WORKER_CONCURRENCY"
  | "NAP_WORKER_FALLBACK_POLL_SECONDS"
  | "NAP_DRAIN_TIMEOUT_SECONDS"
  | "NAP_CAPTURE_CONCURRENCY"
  | "NAP_REAP_IDLE_MINUTES"
  | "NAP_VIEWER_KEEP_WARM_MINUTES"
  | "NAP_REAP_INTERVAL_SECONDS"
  | "NAP_JANITOR_INTERVAL_SECONDS"
> &
  // Optional here, defaulted below, so a composition with no environment need not spell them.
  Partial<Pick<Env, "NAP_EFFORT" | "NAP_MODEL_PINS" | "NAP_MODEL_BASE_URL">>;

/**
 * Which part of the deployment this process is.
 *
 * `docs/scaling-design.md` §4 and §13: an API pod owns HTTP, WebSockets, auth and admission and
 * executes nothing; a worker pod owns executing turns and serves nothing; the reaper owns the
 * periodic tidying — idle projects, orphaned requests, leaked capacity, expired rate events — and
 * neither serves nor executes. `all` is the three in one process, which is what a
 * single-container deployment, the local fixtures and every test compose.
 *
 * **The reaper is one replica and the others are many**, which is the reason it is a role of its
 * own rather than a job the workers share: several sweeps at once would each snapshot and destroy
 * the same project, and the second one would do it to a sandbox that is already gone. One replica
 * is not quite enough on its own either — a rolling update runs two for a few seconds — so the
 * sweep is additionally guarded by `sweepLock`.
 *
 * It gates the *loops*, never the objects: a worker still builds the Hono app it never serves and
 * an API still builds the runtime it never drives, because the alternative is a composition
 * function per role and three sets of assumptions about which dependencies each is allowed to
 * skip. Nothing here has a side effect until something starts it.
 */
export type NapRole = "api" | "worker" | "reaper" | "all";

export type NapDeps = {
  sessionStarts?: SessionStartStore;
  sessionNavigation?: SessionNavigationStore;
  /**
   * Settles sessions on their owners' behalf, on the reaper's tick and under its lock. Absent
   * settles nothing, which is right for a composition with no database behind it.
   */
  autoSettle?: SessionAutoSettler;
  /**
   * Where a model's session title is claimed and written (docs/adr/0031). Absent, every name is
   * the trimmed seed and Regenerate title is refused, which is right with no database behind it.
   */
  titles?: ProjectTitleStore;
  github?: { store: GitHubStore; app: GitHubApp | null; broker?: GitBroker };
  config: NapConfig;
  /** Defaults to `all`: a composition that was not told is one process doing everything. */
  role?: NapRole;
  /** Where this composition reports from. Also installed as the root logger by boot, not here. */
  logger: Logger;
  /**
   * Reads OpenRouter's model catalog. Given, a composition that serves refreshes the lines from it
   * at once and hourly; absent, the lines stay on the committed snapshot, which is what a test or a
   * script with no network wants. Only a serving role reads it: admission is where a line becomes a
   * version, and a worker runs the version its row already names.
   */
  fetchCatalog?: () => Promise<unknown>;

  sessions: SessionStore;
  projects: ProjectStore;
  /** The reaper's slice of the same tables: which projects hold a sandbox, and since when. */
  projectSandboxes: ProjectSandboxStore;
  /**
   * The ceiling on how many sandboxes exist at once — the only thing bounding this deployment's
   * E2B bill, and the reason it is required rather than optional.
   *
   * The route's quota check in `limits.sandboxes` is a cheap refusal in front of this and is not
   * authoritative: it counts and then, some time later, something creates. This is claimed at the
   * moment of creation, atomically, so a burst of admissions cannot all find themselves under the
   * cap at once. A composition that forgot it would run unlimited and every test would still
   * pass, which is exactly how the limits block once failed to reach boot at all.
   */
  capacity: SandboxCapacity;
  /**
   * How fast one person may spend, in both tiers — the other ceiling that bounds the bill, and
   * required for the same reason `capacity` is.
   *
   * **Two limiters, never one shared.** The window is per tier as well as per user, so a single
   * allowance would let somebody's paid turns eat their free one and make "5 free turns an hour"
   * mean something different depending on what else they did.
   *
   * Handed in rather than constructed here because the window lives in Postgres now: a limiter
   * needs a database, and what a deployment is willing to spend is boot's fact rather than the
   * composition's. A composition given a per-process limiter still works — it is what a test
   * wants — but it is one allowance per replica, which is the thing this stopped being.
   */
  rateLimits: { rate: TurnRateLimiter; freeRate: TurnRateLimiter };
  /**
   * Where an admitted turn is written down, and where this composition's worker takes it from.
   *
   * Required, and the reason it cannot be optional is the one `capacity` gives: a composition
   * without it would type-check, boot, accept turns and run none of them. **One queue per
   * database, never per process** — the whole point is that the lease is visible to every replica.
   *
   * It steers too (ADR-0028), and that is one dependency rather than two because it has to be one
   * store: admitting a message to a running turn is fenced against the end of that turn on the
   * turn request's own row, which a second store could not see.
   */
  queue: TurnQueue & SteerQueue;
  /**
   * How the reaper puts back capacity nothing gave back, if this composition can offer it.
   *
   * Optional because both halves are real infrastructure — the reservations table and the
   * provider's own list of what it is running — and a composition holding neither still serves
   * every request. What it loses is self-healing: a process killed mid-creation costs a slot of
   * the ceiling until the next deploy, and a sandbox created just before the row recording it
   * failed is billed until somebody notices.
   */
  reconcile?: { reconciler: CapacityReconciler; inventory: SandboxInventory };
  /**
   * What stops two reapers sweeping at once, if this composition was given one.
   *
   * Only the idle sweep asks it, and only in a process whose role sweeps. Absent means "sweep
   * whenever the timer says so", which is right for a single-container deployment and for every
   * test, and wrong for a deployment where a rollout briefly runs two reapers — see `SweepLock`.
   */
  sweepLock?: SweepLock;
  snapshots: SnapshotStore;
  userKeys: UserKeyStore;
  /**
   * One store and one bus, handed to the runtime that publishes *and* the socket that
   * subscribes. Taking them as one pair rather than two is the point: a second pair type-checks,
   * boots, and streams nothing (`docs/gotchas/api.md`).
   */
  events: EventStore;
  bus: EventBus;
  /**
   * How a cancel reaches a worker in another process before its next renewal. Null where nothing
   * crosses processes.
   *
   * Required rather than optional because forgetting it would be silent: every cancel would still
   * work, up to fifteen seconds late, with a paid model running throughout.
   */
  cancels: CancelChannel | null;
  /**
   * What wakes an idle worker when a request may have become claimable. Null where nothing crosses
   * processes, and then the worker polls the queue every tenth of a second, as it always did.
   *
   * Only the listening half is used here: the announcing half is handed to whatever writes turn
   * requests — the queue and the two stores that insert them inside their own transactions — when
   * boot constructs them, because each announces after its own commit.
   *
   * Required rather than optional because forgetting it would be silent in the worst way: every
   * turn would still start, after a tenth of a second, and every idle worker would go on asking the
   * database ten times a second for ever.
   */
  claims: ClaimChannel | null;
  /**
   * What tells an open tab its owner's session list changed. Only the listening half is used here,
   * behind `/ws/account`; the writers are handed the announcing half when boot builds them. Null
   * leaves that route out, and tabs read their list on a timer as they always did. Required for the
   * reason `claims` is: forgetting it would be silent.
   */
  sessionList: SessionListChannel | null;
  sandbox: SandboxManager;
  objects: ObjectStore;
  /** Model policy is the provider's; which provider it is, is the caller's. */
  provider: LLMProvider;
  desktop?: DesktopInputTransport;
  recordings?: SandboxRecordings;
  computerAccess?: Pick<ComputerAccessDeps, "access" | "secret">;
  /**
   * A browser to photograph finished turns with, if this deployment has one.
   *
   * Handed over unbounded: this composition is what puts a semaphore in front of it, because how
   * many browsers may be open at once is a property of the *process running turns* rather than of
   * the browser, and only this layer knows what that process's concurrency is.
   */
  capture?: PageCapture;

  /** Sign-in and the OAuth callback, if this composition has any. */
  auth?: AuthInstance;
  /** How a request becomes a caller. Defaults to `auth.getUser`; absent means refuse everyone. */
  authenticate?: Authenticate;
  /** The secret that seals the keys people bring with them. */
  encryptionKey: EncryptionKey;
  verifyKey: VerifyKey;
  createProject: (options: { userId: string; name?: string }) => Promise<CreatedProject>;
  /**
   * Turning a request into a WebSocket, which needs a running `Bun.serve` and so cannot be
   * built here — see `UpgradeWebSocket`.
   */
  upgradeWebSocket: UpgradeWebSocket;
  /**
   * What `/health` reports. Built by the caller because the sandbox provider's `ping()` is
   * deliberately not on the `SandboxManager` port — "is E2B up?" is a question about the
   * deployment, not about one project's workspace. Absent means liveness only.
   */
  health?: HealthProbe;
  /**
   * What `/readyz` answers with a status code — narrower than `health`, and built by the caller
   * for the same reason. Absent means ready. See `AppDeps.readiness`.
   */
  readiness?: HealthProbe;
  /**
   * How a worker pod says its claim loop is still going round, if anything is asking.
   *
   * A dep rather than a setting, because the answer is a side effect on a filesystem and this file
   * decides no policy and touches no infrastructure. Only a role that claims ever calls it; absent
   * means nothing is watching, which is every test and every single-container deployment.
   */
  onClaimTick?: () => void;
};

export type ComposedNap = {
  github: { stop: () => void };
  /** Refreshing the model catalog, in a composition that serves and was given a way to read it. */
  catalog: { stop: () => void };
  app: Hono<{ Variables: AuthVariables }>;
  runtime: SingleAgentRuntime;
  /**
   * Which requests are running *in this process*, and nothing else now that "busy" is a lease. No
   * deployed process finds anything here, since a cancel lands on an API pod and the turn runs on a
   * worker; only scripts and tests do. See docs/adr/0023.
   */
  registry: TurnRegistry;
  /**
   * Already claiming, unless the role is `api`, in which case it never claims anything. The caller
   * owns stopping it either way — on a signal, or at the end of a test. Stopping it drains the turns
   * first and then stops the thumbnail lane, which can add up to the lane's own short grace for
   * pictures still being taken.
   */
  worker: TurnWorker;
  /** Already sweeping, unless the role is `api`. The caller owns stopping it. */
  reaper: { stop: () => void };
  /**
   * Already looking for turns whose worker died, unless the role is `api`. The caller owns
   * stopping it.
   *
   * A schedule of its own rather than a share of the reaper's: an idle project can wait a minute
   * to be put away, and a chat pane waiting on a turn that will never finish cannot.
   */
  janitor: { stop: () => void };
  /**
   * What this process is holding, exposed at `/metrics` by whichever role serves.
   *
   * Returned as well as wired, because an autoscaler would read it out of a scrape and a test has
   * to be able to read it without one. See `metrics.ts`.
   */
  metrics: Metrics;
};
