/**
 * What the local fixture scripts (`verify-nap.ts`, `computer-local.ts`, `computer-preview.ts`)
 * share: one composition of Nap on a throwaway Postgres, and its seeded owner. The start-up and
 * clean-up bookkeeping they share is `script-lifecycle.ts`.
 *
 * Each script used to build its own `composeNap` call, and the copies drifted from production:
 * one shipped without `titles`, so "Regenerate title" answered "titles are not available here".
 * `composeLocalNap` builds every Postgres store the way `bootNap` (`src/boot.ts`) does with no
 * `LISTEN` connection, so a script differs from production only in the fakes it passes in.
 * `test/local-nap.test.ts` fails when boot builds a store this file does not.
 */
import { randomBytes } from "node:crypto";
import { PostgresGitHubStore } from "@nap/db/github-store";
import { InProcessEventBus } from "@nap/db/in-process-event-bus";
import { InProcessNotifyTransport } from "@nap/db/in-process-notify-transport";
import { PostgresEventStore } from "@nap/db/postgres-event-store";
import { PostgresProjectComputerAccess } from "@nap/db/postgres-project-computer-access";
import { PostgresProjectSandboxStore } from "@nap/db/postgres-project-sandbox-store";
import { PostgresProjectStore } from "@nap/db/postgres-project-store";
import { PostgresProjectTitleStore } from "@nap/db/postgres-project-title-store";
import { PostgresSandboxCapacity } from "@nap/db/postgres-sandbox-capacity";
import { PostgresSessionListChannel } from "@nap/db/postgres-session-list-channel";
import { PostgresSessionStore } from "@nap/db/postgres-session-store";
import { PostgresSnapshotStore } from "@nap/db/postgres-snapshot-store";
import { PostgresTurnQueue } from "@nap/db/postgres-turn-queue";
import { PostgresTurnRateLimiter } from "@nap/db/postgres-turn-rate-limiter";
import { PostgresUserKeyStore } from "@nap/db/postgres-user-key-store";
import { users } from "@nap/db/schema";
import { createProjectSession } from "@nap/db/session-bootstrap";
import { PostgresSessionNavigationStore } from "@nap/db/session-navigation-store";
import { PostgresSessionStartStore } from "@nap/db/session-start-store";
import type { DesktopInputTransport } from "@nap/shared/ports/desktop-input-transport";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type { SandboxRecordings } from "@nap/shared/ports/sandbox-recordings";
import { InMemoryObjectStore } from "@nap/storage/testing/in-memory-object-store";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { upgradeWebSocket } from "hono/bun";
import type { VerifyKey } from "../src/account/routes.ts";
import { encryptionKeyFrom } from "../src/account/secret-box.ts";
import type { AuthInstance } from "../src/auth/auth.ts";
import { composeNap, type NapConfig } from "../src/compose.ts";
import type { GitHubApp } from "../src/github/app.ts";
import type { GitBroker } from "../src/github/git-broker.ts";
import { createLogger } from "../src/logger.ts";

/** Wide enough that no fixture ever reaches a turn ceiling by accident. */
const TURNS = { limit: 1_000, windowMs: 3_600_000 };

/**
 * Nap composed as `bootNap` composes it, on the fakes a script passes in. Turns are admitted up to
 * `TURNS`, and sandboxes up to the config's own ceilings, so the routes and the capacity store read
 * the same numbers.
 */
export function composeLocalNap(options: {
  db: PostgresJsDatabase;
  config: NapConfig;
  auth: AuthInstance;
  /** Signs the desktop's access tokens; the auth secret in production. */
  secret: string;
  sandbox: SandboxManager;
  provider: LLMProvider;
  verifyKey: VerifyKey;
  desktop?: { transport: DesktopInputTransport; recordings?: SandboxRecordings };
  github?: { app: GitHubApp; broker: GitBroker };
}) {
  const { db, config } = options;
  // One process serves the sockets and writes every row, so its notices need go nowhere else, as
  // `bootNap` arranges it with no `LISTEN` connection.
  const sessionList = new PostgresSessionListChannel(db, new InProcessNotifyTransport(), {
    hearing: () => true,
  });
  const navigation = new PostgresSessionNavigationStore(db, { sessionList });
  const stores = {
    sessions: new PostgresSessionStore(db, { sessionList }),
    queue: new PostgresTurnQueue(db, { claims: null, sessionList }),
    snapshots: new PostgresSnapshotStore(db),
    events: new PostgresEventStore(db),
    bus: new InProcessEventBus(),
    objects: new InMemoryObjectStore(),
  };
  const github =
    options.github === undefined
      ? undefined
      : { store: new PostgresGitHubStore(db, { claims: null, sessionList }), ...options.github };
  const composed = composeNap({
    ...stores,
    ...(github === undefined ? {} : { github }),
    config,
    auth: options.auth,
    logger: createLogger({ level: "warn" }),
    projects: new PostgresProjectStore(db, { sessionList }),
    projectSandboxes: new PostgresProjectSandboxStore(db, { sessionList }),
    capacity: new PostgresSandboxCapacity(db, {
      perUser: config.NAP_MAX_SANDBOXES_PER_USER,
      total: config.NAP_MAX_SANDBOXES_TOTAL,
    }),
    rateLimits: {
      rate: new PostgresTurnRateLimiter(db, { ...TURNS, tier: "paid" }),
      freeRate: new PostgresTurnRateLimiter(db, { ...TURNS, tier: "free" }),
    },
    userKeys: new PostgresUserKeyStore(db),
    cancels: null,
    claims: null,
    sessionList,
    sandbox: options.sandbox,
    ...(options.desktop === undefined
      ? {}
      : {
          desktop: options.desktop.transport,
          ...(options.desktop.recordings === undefined
            ? {}
            : { recordings: options.desktop.recordings }),
          computerAccess: {
            access: new PostgresProjectComputerAccess(db, { claims: null, sessionList }),
            secret: options.secret,
          },
        }),
    provider: options.provider,
    encryptionKey: encryptionKeyFrom(randomBytes(32).toString("base64")),
    verifyKey: options.verifyKey,
    sessionStarts: new PostgresSessionStartStore(db, { claims: null, sessionList }),
    sessionNavigation: navigation,
    autoSettle: navigation,
    titles: new PostgresProjectTitleStore(db, { sessionList }),
    createProject: (project) => createProjectSession(db, project, { sessionList }),
    upgradeWebSocket,
  });
  /** Stops the loops the composition started: sweeps and timers first, then the worker's drain. */
  const stop = async () => {
    composed.github.stop();
    composed.reaper.stop();
    composed.janitor.stop();
    await composed.worker.stop();
  };
  return { composed, stop, github, ...stores };
}

/** Signs a person up through the real auth handler and returns their row. */
export async function signUpLocalOwner(
  db: PostgresJsDatabase,
  auth: AuthInstance,
  person: { api: string; web: string; name: string; email: string; password: string },
): Promise<typeof users.$inferSelect> {
  const { api, web, ...body } = person;
  const signedUp = await auth.handler(
    new Request(`${api}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin: web, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  if (!signedUp.ok) throw new Error(`Local sign-up failed: ${signedUp.status}`);
  const [owner] = await db.select().from(users).where(eq(users.email, person.email));
  if (!owner) throw new Error("The local owner is missing after sign-up.");
  return owner;
}
