/**
 * What `composeNap` hands `createApp`: every route group's dependencies, built from the pieces the
 * composition already made. Apart from `compose.ts` because it is a third of the wiring and is
 * read on its own (which store a route reads, which limits it answers to). It builds nothing and
 * starts nothing: `composeNap` calls it at the point it always built this object, and nothing in
 * it has a side effect beyond `createSessionListHub`, which runs exactly where it did.
 */

import type { ProjectComputer } from "@nap/runtime/project-computer";
import { readRepositoryPreviewPort } from "@nap/runtime/repository-environment";
import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import type { AppDeps } from "./app.ts";
import type { Authenticate } from "./auth/auth.ts";
import type { NapDeps } from "./compose-deps.ts";
import type { GitHubIntegration } from "./github/integration.ts";
import type { Metrics } from "./metrics.ts";
import type { ModelCatalog } from "./models/model-catalog.ts";
import type { SessionTitler } from "./projects/session-titler.ts";
import type { ModelPolicy } from "./turns/model-access.ts";
import type { TurnRegistry } from "./turns/registry.ts";
import type { CallerKeys } from "./turns/routes.ts";
import { createSessionListHub } from "./ws/session-list-hub.ts";

/** What `composeNap` built before the app, under the names it gave them there. */
export type AppParts = {
  computer: ProjectComputer | undefined;
  github: GitHubIntegration | undefined;
  titler: SessionTitler | undefined;
  openCallerKey: CallerKeys;
  models: ModelPolicy;
  catalog: ModelCatalog;
  metrics: Metrics;
  authenticate: Authenticate | undefined;
  registry: TurnRegistry;
  occupied: (projectId: string, sessionIds: string[]) => Promise<boolean>;
};

export function appDeps(deps: NapDeps, parts: AppParts): AppDeps {
  const { config, logger } = deps;
  const {
    computer,
    github,
    titler,
    openCallerKey,
    models,
    catalog,
    metrics,
    authenticate,
    registry,
    occupied,
  } = parts;
  return {
    testRecordings: { sessions: deps.sessions, events: deps.events, objects: deps.objects },
    ...(deps.computerAccess && deps.desktop && computer
      ? {
          computerAccess: {
            ...deps.computerAccess,
            computer,
            desktop: deps.desktop,
            sessions: deps.sessions,
            previewPort: async (session) => {
              const repository = await deps.github?.store.repository(
                session.projectId,
                session.userId,
              );
              if (!repository) return TEMPLATE_DEV_PORT;
              if (!session.sandboxId) return null;
              const running = await readRepositoryPreviewPort({
                sandbox: deps.sandbox,
                sandboxId: session.sandboxId,
                fallback: repository.environment.previewPort,
              });
              return running.ok ? running.value : null;
            },
          },
        }
      : {}),
    computerScreenshots: { sessions: deps.sessions, events: deps.events, objects: deps.objects },
    ...(deps.sessionNavigation === undefined
      ? {}
      : { sessionNavigation: { store: deps.sessionNavigation, webOrigin: config.NAP_WEB_ORIGIN } }),
    ...(deps.sessionStarts === undefined
      ? {}
      : {
          sessionStarts: {
            titles: titler,
            store: deps.sessionStarts,
            projects: deps.projects,
            webOrigin: config.NAP_WEB_ORIGIN,
            github:
              github === undefined || deps.github === undefined
                ? undefined
                : { integration: github, app: deps.github.app },
            admission: {
              keys: openCallerKey,
              models,
              limits: {
                ...deps.rateLimits,
                projects: deps.projects,
                sandboxes: {
                  perUser: config.NAP_MAX_SANDBOXES_PER_USER,
                  total: config.NAP_MAX_SANDBOXES_TOTAL,
                },
                freeSandboxes: {
                  perUser: config.NAP_FREE_MAX_SANDBOXES_PER_USER,
                  total: config.NAP_MAX_SANDBOXES_TOTAL,
                },
              },
            },
          },
        }),
    ...(github === undefined || deps.github === undefined
      ? {}
      : {
          github: {
            store: deps.github.store,
            app: deps.github.app,
            integration: github,
            projects: deps.projects,
            queue: deps.queue,
            webOrigin: config.NAP_WEB_ORIGIN,
            admission: {
              keys: openCallerKey,
              models,
              limits: {
                ...deps.rateLimits,
                projects: deps.projects,
                sandboxes: {
                  perUser: config.NAP_MAX_SANDBOXES_PER_USER,
                  total: config.NAP_MAX_SANDBOXES_TOTAL,
                },
                freeSandboxes: {
                  perUser: config.NAP_FREE_MAX_SANDBOXES_PER_USER,
                  total: config.NAP_MAX_SANDBOXES_TOTAL,
                },
              },
            },
          },
        }),
    logger,
    metrics,
    ...(deps.health === undefined ? {} : { health: deps.health }),
    ...(deps.readiness === undefined ? {} : { readiness: deps.readiness }),
    // The browser app is on another port, so every request it makes is cross-origin and every
    // session cookie depends on this being right.
    webOrigin: config.NAP_WEB_ORIGIN,
    ...(deps.auth === undefined ? {} : { auth: deps.auth }),
    // The same instance answers "who is this?" for every guarded route. Passing the function
    // rather than letting `createApp` reach into `auth` keeps the app's dependency a plain one.
    ...(authenticate === undefined ? {} : { authenticate }),
    stream: {
      store: deps.events,
      bus: deps.bus,
      sessions: deps.sessions,
      upgradeWebSocket: deps.upgradeWebSocket,
      ...(deps.auth === undefined ? {} : { tickets: deps.auth.streamTickets }),
      // The same store the reaper's sweep reads, so a viewer on this pod is seen from that one.
      viewers: deps.projectSandboxes,
      ...(deps.sessionList === null ? {} : { sessionList: createSessionListHub(deps.sessionList) }),
    },
    files: { sessions: deps.sessions, sandbox: deps.sandbox },
    account: {
      keys: deps.userKeys,
      encryptionKey: deps.encryptionKey,
      verify: deps.verifyKey,
    },
    models: {
      policy: models,
      isNew: (line) => catalog.isNew(line),
      // The stored record, not the opened key: the picker needs the platform and the hint, and
      // nothing on that route spends anything.
      keys: (userId) => deps.userKeys.get(userId),
    },
    turns: {
      queue: deps.queue,
      registry,
      ...(deps.cancels === null ? {} : { cancels: deps.cancels }),
      sessions: deps.sessions,
      // Who pays for each turn, which is also what decides the models they may name.
      keys: openCallerKey,
      titles: titler,
      models,
      // The same store the project routes list from, so a project named on its first turn and one
      // renamed by hand are written through one code path.
      projects: deps.projects,
      // What one person, and everybody together, may have running at once. This endpoint is the
      // only place either ceiling is applied *early* — the sandbox one is applied for real when a
      // sandbox is created, and `sandbox-quota.ts` says why the cheap refusal is worth keeping.
      limits: {
        rate: deps.rateLimits.rate,
        // The tighter one, for turns this deployment is paying for. Its own limiter rather than
        // its own number, so a person's paid turns cannot eat their free allowance.
        freeRate: deps.rateLimits.freeRate,
        projects: deps.projects,
        sandboxes: {
          perUser: config.NAP_MAX_SANDBOXES_PER_USER,
          total: config.NAP_MAX_SANDBOXES_TOTAL,
        },
        freeSandboxes: {
          perUser: config.NAP_FREE_MAX_SANDBOXES_PER_USER,
          total: config.NAP_MAX_SANDBOXES_TOTAL,
        },
      },
    },
    projects: {
      projects: deps.projects,
      projectSandboxes: deps.projectSandboxes,
      snapshots: deps.snapshots,
      objects: deps.objects,
      sandbox: deps.sandbox,
      createProject: deps.createProject,
      // The same queue the turn routes write to, and the same one this composition's worker
      // claims from: an open is a `resume` request that takes the session's lease exactly as a
      // turn does, which is what stops the two starting two sandboxes for one project.
      queue: deps.queue,
      // Opening a project can continue a job a restart left open, which spends tokens — so it is
      // billed exactly as a turn is, to whoever is standing in front of it.
      models: { keys: openCallerKey, policy: models },
      // The same store and bus the socket subscribes to, or a close would append `preview.stopped`
      // to a log nobody is listening on.
      events: { events: deps.events, bus: deps.bus },
      // A close destroys a sandbox, so it is where that sandbox's slot comes back.
      capacity: deps.capacity,
      // Resuming makes a sandbox, so it answers to the same ceilings a turn does.
      limits: {
        projects: deps.projects,
        sandboxes: {
          perUser: config.NAP_MAX_SANDBOXES_PER_USER,
          total: config.NAP_MAX_SANDBOXES_TOTAL,
        },
        freeSandboxes: {
          perUser: config.NAP_FREE_MAX_SANDBOXES_PER_USER,
          total: config.NAP_MAX_SANDBOXES_TOTAL,
        },
      },
      // The lease in the queue, which is what "busy" means everywhere now: the same rows the
      // reaper's sweep filters on, and the same rows a worker on another pod is holding. The
      // in-memory registry this replaced knew only about turns claimed in *this* process, so an
      // API pod composed apart from its workers read every busy session as idle and would happily
      // close a project mid-turn.
      isBusy: (sessionIds, projectId) => occupied(projectId, sessionIds),
      titles: titler,
    },
  };
}
