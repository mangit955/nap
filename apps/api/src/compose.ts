/**
 * The composition: everything above the infrastructure, assembled from parts somebody else chose.
 *
 * `createApp` has always taken its dependencies injected; the layer underneath it — the runtime,
 * the context engine, the agent, the limiters, the reaper — was assembled by `index.ts` as
 * top-level side effects, which meant it could be built exactly one way: against E2B, R2,
 * OpenRouter and Postgres, at boot, in that process. Nothing else could build the same system
 * with different parts, so nothing else could measure it, and a second entrypoint would have had
 * to grow its own copy of the wiring and then drift from this one.
 *
 * So this file takes the infrastructure as arguments and returns the composed pieces, and
 * `bootNap` in `boot.ts` is the thin thing that reads the environment and calls it. **It decides no
 * policy of its own** — every number comes from `config`, every port from the caller — and that
 * is what makes a composition with fakes the same system rather than a similar one.
 *
 * What deliberately stays in `boot.ts`: reading and validating the environment, constructing the
 * real clients, the boot log line, and the signal handlers. Those are things a *process* does.
 *
 * **One composition, three processes.** `role` is what an API pod, a worker pod and the reaper
 * differ by, and it is a switch on what is *started* rather than on what is built: all three
 * assemble the same system from the same parts, and each turns on only the loops that are its job.
 * A composition function per role would have been three copies of six hundred lines of wiring, and
 * the copies would have drifted the first time somebody changed one.
 */

import { NapAgentService } from "@nap/agent/agent-service";
import { NapReviewer } from "@nap/agent/reviewer";
import { NapContextEngine } from "@nap/context/context-engine";
import { NoopMemoryProvider } from "@nap/context/noop-memory-provider";
import { REVIEW_PROMPTS } from "@nap/context/review-prompt";
import { sweepOrphanedRequests } from "@nap/runtime/janitor";
import { ProjectComputer } from "@nap/runtime/project-computer";
import { sweepIdleProjects } from "@nap/runtime/reaper";
import { readRepositoryPreviewPort } from "@nap/runtime/repository-environment";
import { SingleAgentRuntime } from "@nap/runtime/single-agent-runtime";
import { startSweeping } from "@nap/runtime/sweep-schedule";
import { ThumbnailLane } from "@nap/runtime/thumbnail-lane";
import { startTurnWorker, type TurnWorker } from "@nap/runtime/turn-worker";
import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { open } from "./account/secret-box.ts";
import { createApp } from "./app.ts";
import type { ComposedNap, NapDeps } from "./compose-deps.ts";
import { ServerGitBroker } from "./github/git-broker.ts";
import { GitHubIntegration } from "./github/integration.ts";
import { GitHubEventProcessor } from "./github/webhook.ts";
import { createMetrics } from "./metrics.ts";
import { composeModels } from "./models/model-catalog.ts";
import { SessionTitler } from "./projects/session-titler.ts";
import { resolveTitleAccess } from "./turns/model-access.ts";
import { TurnRegistry } from "./turns/registry.ts";
import { createSessionListHub } from "./ws/session-list-hub.ts";

// The contract lives in `compose-deps.ts`; importers keep this path.
export type { ComposedNap, NapConfig, NapDeps, NapRole } from "./compose-deps.ts";

/**
 * A background loop this role does not run.
 *
 * Returned rather than `undefined` so that every caller's shutdown sequence is the same three
 * lines whichever half it composed: a process that has to ask which of its pieces exist before it
 * can stop them is a process that will one day forget to stop one.
 */
const NOT_STARTED = { stop: () => {} };
const NOT_CLAIMING: TurnWorker = { stop: async () => {} };

export function composeNap(deps: NapDeps): ComposedNap {
  const { config, logger } = deps;
  const role = deps.role ?? "all";
  /** The part that executes: the claiming loop, and nothing else. */
  const executes = role === "worker" || role === "all";
  /** The part that tidies: both timers, and nothing else. */
  const sweeps = role === "reaper" || role === "all";

  /** The part that admits: routes, and the catalog that turns a line into a version. */
  const serves = role === "api" || role === "all";

  const {
    catalog,
    policy: models,
    refresh: catalogRefresh,
  } = composeModels({
    config,
    logger,
    ...(serves && deps.fetchCatalog !== undefined ? { fetchCatalog: deps.fetchCatalog } : {}),
  });

  const registry = new TurnRegistry();
  // Absent means refuse, not allow — see `requireUser`. Boot always has an auth instance, and a
  // test that wants a stub caller passes one directly rather than assembling a whole library.
  const authenticate = deps.authenticate ?? deps.auth?.getUser;

  const github =
    deps.github === undefined
      ? undefined
      : new GitHubIntegration({
          store: deps.github.store,
          app: deps.github.app,
          broker: deps.github.broker ?? new ServerGitBroker(),
          sandbox: deps.sandbox,
          sessions: deps.sessions,
          objects: deps.objects,
          snapshots: deps.snapshots,
          events: deps.events,
          bus: deps.bus,
        });
  if (deps.desktop && !deps.computerAccess)
    throw new Error("Desktop input requires a durable reservation store.");
  const computer =
    deps.desktop && deps.computerAccess
      ? new ProjectComputer({
          access: deps.computerAccess.access,
          transport: deps.desktop,
          // An abandoned computer is written into every session's log, so history and the
          // restored workspace do not silently disagree.
          announce: {
            events: deps.events,
            bus: deps.bus,
            sessionIds: async ({ projectId, userId }) =>
              (await deps.projects.get(projectId, userId))?.sessionIds ?? [],
          },
        })
      : undefined;
  const occupied = async (projectId: string, sessionIds: string[]): Promise<boolean> => {
    try {
      return (
        (await deps.queue.anyLeased(sessionIds)) ||
        (await deps.computerAccess?.access.occupied(projectId)) === true
      );
    } catch {
      return true;
    }
  };
  /**
   * A picture of each finished job, and of each project coming back up, taken outside the lease.
   *
   * The two numbers are this composition's to choose because both depend on the worker: a browser
   * is about a gigabyte of images and a memory spike per page load, so at 25 turns in flight
   * photographing them all at once is an OOM kill that costs every one of those turns, and
   * `NAP_WORKER_CONCURRENCY` is the most that can finish together and so the most worth keeping in
   * line. A worker with more waiting than that is falling behind, and a stale card costs nothing.
   */
  const thumbnails =
    deps.capture === undefined
      ? undefined
      : new ThumbnailLane({
          sandbox: deps.sandbox,
          capture: deps.capture,
          objects: deps.objects,
          concurrency: config.NAP_CAPTURE_CONCURRENCY,
          maxQueued: config.NAP_WORKER_CONCURRENCY,
        });
  const runtime = new SingleAgentRuntime({
    ...(github === undefined ? {} : { repository: github }),
    sessions: deps.sessions,
    sandbox: deps.sandbox,
    ...(computer === undefined
      ? {}
      : {
          computer: {
            coordinator: computer,
            objects: deps.objects,
            ...(deps.recordings ? { recordings: deps.recordings } : {}),
          },
        }),
    // With these, a project outlives its sandbox: a session whose sandbox is gone is restored
    // from its last snapshot rather than starting again from an empty template.
    objects: deps.objects,
    snapshots: deps.snapshots,
    ...(thumbnails === undefined ? {} : { thumbnails }),
    // Where the ceiling is really enforced: at the point a sandbox is created, not at the route
    // that asked for one.
    capacity: deps.capacity,
    sandboxTtlMs: config.NAP_SANDBOX_TTL_MINUTES * 60 * 1000,
    context: new NapContextEngine({ budgetTokens: config.NAP_CONTEXT_BUDGET_TOKENS }),
    agent: new NapAgentService({
      provider: deps.provider,
      budget: { maxSteps: config.NAP_MAX_STEPS },
      fallbackModel: config.NAP_FALLBACK_MODEL,
      subagentModels:
        config.NAP_SUBAGENT_MODEL === undefined
          ? undefined
          : { explore: config.NAP_SUBAGENT_MODEL },
    }),
    // On the agent's provider, so a review runs on the turn's model and account (ADR-0036 D5). A
    // review still running commands on its last step is asked for its report instead of ending
    // `failed`, which would block nothing (ADR-0036, amended 2026-12-10).
    reviewer: new NapReviewer({
      provider: deps.provider,
      prompts: REVIEW_PROMPTS,
      reportAfterLastStep: true,
    }),
    events: deps.events,
    bus: deps.bus,
    memory: new NoopMemoryProvider(),
  });

  /**
   * The one place ciphertext becomes a credential.
   *
   * It answers `null` for anything it cannot open — a key sealed under a secret that has since
   * been rotated — which puts that person back on the free tier rather than failing their turn
   * with something they cannot act on. Their next save fixes it, and the log line says why.
   */
  const openCallerKey = async (userId: string) => {
    const stored = await deps.userKeys.get(userId);
    if (stored === null) return null;

    const opened = open({ ciphertext: stored.ciphertext, iv: stored.iv }, deps.encryptionKey);
    if (!opened.ok) {
      logger.warn({ userId, reason: opened.reason }, "stored API key could not be opened");
      return null;
    }

    return { platform: stored.platform, apiKey: opened.value };
  };

  /** Session titles, paid for as this person's turns are: `resolveTitleAccess` decides. */
  const titler =
    deps.titles === undefined
      ? undefined
      : new SessionTitler({
          store: deps.titles,
          provider: deps.provider,
          events: deps.events,
          bus: deps.bus,
          access: async (userId) =>
            resolveTitleAccess({ key: await openCallerKey(userId), policy: models }),
        });

  // Built for every role, and served by whichever one serves. A worker's copy counts nothing
  // because a worker holds no sockets, which is the honest reading of that pod rather than a
  // missing series — and one composition means nobody has to remember which roles have a gauge.
  const metrics = createMetrics();

  const githubSchedule =
    !sweeps || github === undefined || deps.github?.app === null
      ? NOT_STARTED
      : startSweeping({
          intervalMs: 15_000,
          holdProcessOpen: role === "reaper",
          sweep: async () => {
            if (deps.sweepLock !== undefined && !(await deps.sweepLock.held())) return;
            await new GitHubEventProcessor(github).tick();
          },
          onError: (error) =>
            logger.warn(
              { err: error },
              "GitHub sweep was interrupted; durable deliveries will retry.",
            ),
        });
  const app = createApp({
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
  });

  /**
   * Sweeps up sandboxes nobody is using, snapshotting each one before destroying it.
   *
   * **It is a process of its own now**, and no longer travels with the turns. It used to have to:
   * the busy check was an in-memory registry, so only the process holding the turns could answer
   * it. Reading the lease instead frees the sweep to run anywhere — and it must run in exactly
   * one place, because several replicas would each snapshot and destroy the same project, the
   * second one against a sandbox that is already gone.
   *
   * **One replica is not the guarantee; `sweepLock` is.** A rolling update runs the new reaper
   * while the old one is still shutting down, so each tick asks the lock first and does nothing
   * if another process holds it. A composition with no lock sweeps unguarded, which is right for
   * a single container and for tests.
   *
   * The busy check stays a *filter* rather than becoming a lock over the project, which is the
   * character `sweepIdleProjects` was written with: a turn that starts in the moment between the
   * check and the destroy loses its sandbox and is restored from the snapshot this just took,
   * while a lock held across a teardown means a wedged sweep blocks turns.
   */
  const reaper = !sweeps
    ? NOT_STARTED
    : startSweeping({
        intervalMs: config.NAP_REAP_INTERVAL_SECONDS * 1000,
        // In the reaper process this timer is the only thing referencing the event loop; see
        // `SweepSchedule`. Harmless in a composition that also serves or claims.
        holdProcessOpen: role === "reaper",
        sweep: async () => {
          // Before anything with a cost. Whoever holds the lock is mid-sweep or about to be, and
          // a second process doing this work would be tearing down projects underneath them.
          if (deps.sweepLock !== undefined && !(await deps.sweepLock.held())) return;

          // Turns recorded long enough ago that no window can still count them. Cheap, unrelated to
          // the projects below, and here for the reason reconciliation is: this is the deployment's
          // "come past occasionally and put things right" schedule, and without it the table keeps a
          // row for every visitor who ever sent one message.
          await Promise.all(
            [deps.rateLimits.rate, deps.rateLimits.freeRate].map((limiter) =>
              limiter.sweep().catch((error: unknown) => {
                // Its own catch, not the sweep's: a failure to tidy must not cost this tick the
                // projects it was about to put away, which is the half that spends money.
                logger.error({ err: error }, "could not sweep expired turn rate events");
              }),
            ),
          );

          // Same posture as the rate-event sweep: a bounded statement on the reaper's schedule, with
          // its own catch so a failure here never costs the tick the projects below.
          if (deps.autoSettle !== undefined)
            await deps.autoSettle.autoSettle().then(
              (settled) => {
                if (settled.length > 0) logger.info({ settled }, "sessions auto-settled");
              },
              (error: unknown) => logger.error({ err: error }, "could not auto-settle sessions"),
            );

          return await sweepIdleProjects({
            projects: deps.projectSandboxes,
            sandbox: deps.sandbox,
            objects: deps.objects,
            snapshots: deps.snapshots,
            // A swept sandbox is the main way capacity ever comes back; without this the ceiling
            // would count every project this cluster had ever opened.
            capacity: deps.capacity,
            // The other half of the same tick: slots no path gave back, and sandboxes running under
            // an id nothing in the database ever recorded. See `reconcileCapacity`.
            ...(deps.reconcile === undefined ? {} : { reconcile: deps.reconcile }),
            idleMs: config.NAP_REAP_IDLE_MINUTES * 60 * 1000,
            // Somebody looking at their project is activity too, for at most the cap past its last
            // real activity; kept warm to the sandbox's own lifetime, which outlasts the idle limit
            // so a viewer leaving is caught here, with a snapshot, rather than by the provider.
            viewers: {
              capMs: config.NAP_VIEWER_KEEP_WARM_MINUTES * 60 * 1000,
              keepAliveMs: config.NAP_SANDBOX_TTL_MINUTES * 60 * 1000,
            },
            // The same question the close and delete routes ask, of the same rows: a project is
            // busy while any of its sessions holds a lease, wherever the worker holding it is.
            isBusy: (project) => occupied(project.projectId, project.sessionIds),
            // A swept project's tabs are still open on it, showing an address that is about to stop
            // answering. Same store and bus as everything else, for the same reason.
            announce: { events: deps.events, bus: deps.bus },
          }).then((result) => {
            if (result.reaped.length > 0)
              logger.info({ reaped: result.reaped }, "projects put away");
            // Their sandboxes were reclaimed by something else before we could snapshot them. Worth
            // a line each: a steady stream of these means the lifetimes above are wrong.
            for (const projectId of result.abandoned) {
              logger.warn({ projectId }, "sandbox was already gone; released without a snapshot");
            }
            for (const failure of result.failed)
              logger.error({ failure }, "could not put a project away");

            const reconciled = result.reconciled;
            if (reconciled !== undefined) {
              // Logged only when something moved, because the healthy answer is three empty lists
              // every tick forever. A number that keeps climbing is the signal worth seeing: it
              // means processes are dying between reserving a slot and using it.
              if (
                reconciled.expired.length +
                  reconciled.orphaned.length +
                  reconciled.destroyed.length >
                0
              ) {
                logger.warn(
                  {
                    expired: reconciled.expired.length,
                    orphaned: reconciled.orphaned.length,
                    destroyed: reconciled.destroyed,
                  },
                  "reclaimed sandbox capacity nothing gave back",
                );
              }
              for (const failure of reconciled.failed)
                logger.error({ failure }, "could not reconcile sandbox capacity");
            }
          });
        },
        onError: (error) => logger.error({ err: error }, "reaper sweep threw"),
      });

  /**
   * The loop that actually runs the queued turns, and the whole of what a worker process is.
   *
   * An API composition does not start it, which is the single line that makes an API pod execute
   * nothing: everything above is built the same way either half is composed, and turns reach a
   * worker through the durable queue rather than through anything in this process. Started after
   * the app so the registry it writes to is the same one the cancel route reads.
   */
  const claiming = !executes
    ? NOT_CLAIMING
    : startTurnWorker({
        queue: deps.queue,
        runtime,
        ...(github === undefined
          ? {}
          : { publish: (request, signal) => github.publishQueued(request, signal) }),
        concurrency: config.NAP_WORKER_CONCURRENCY,
        fallbackPollIntervalMs: config.NAP_WORKER_FALLBACK_POLL_SECONDS * 1000,
        ...(deps.claims === null ? {} : { claims: deps.claims }),
        // How long a shutdown waits for turns in flight before aborting them. Config rather than
        // the port's default, because what fits depends on the platform's grace period.
        drainTimeoutMs: config.NAP_DRAIN_TIMEOUT_SECONDS * 1000,
        // The same function the turn route resolves access with — the queue stores only *whether*
        // the asker pays, so this is where their key is re-opened, once the request is claimed.
        credentialsFor: openCallerKey,
        // No free model named, no free tier: what admission refuses, the worker refuses too, for
        // the rows admitted before this deployment stopped paying for anyone.
        paysFor: (model) => model === config.NAP_FREE_MODEL,
        running: registry,
        ...(deps.cancels === null ? {} : { cancels: deps.cancels }),
        // Messages sent to a turn this worker runs are read from the same queue it was claimed from.
        steers: deps.queue,
        // A worker has no port, so this loop coming round is the only liveness signal there is.
        ...(deps.onClaimTick === undefined ? {} : { onClaimTick: deps.onClaimTick }),
      });

  /**
   * Stopping a worker stops what its turns left behind them, and in this order: a turn still
   * draining may yet ask for a picture, and only once none can is the lane's own short wait the
   * last thing between this process and its exit.
   */
  const worker: TurnWorker = {
    stop: async () => {
      await claiming.stop();
      await thumbnails?.stop();
    },
  };

  /**
   * The other half of a worker dying: the request it was holding, and the chat pane waiting on a
   * turn that will never finish.
   *
   * **It lives in the reaper process, on a ticker of its own, and is not under the sweep lock.**
   * That is `docs/scaling-design.md` §24 item 3 answered rather than left open, and each half of
   * it is a separate argument:
   *
   *   - *Same process*, because it is a timer over one table with no sandbox, no object store and
   *     no browser behind it. A process of its own would be a third deployment to run and pay for
   *     in order to hold one query.
   *   - *Its own ticker*, because the two answer to different clocks: an idle project can wait a
   *     minute to be put away, and a chat pane waiting on a turn that will never finish cannot.
   *     `NAP_JANITOR_INTERVAL_SECONDS` is deliberately the tighter of the two.
   *   - *Not under the lock*, because unlike the sweep it is safe to run twice over — the reclaim
   *     holds each row with `for update skip locked`, so two janitors never close out the same
   *     request — and because the moment two of them exist is a rolling update, which is exactly
   *     when a worker is being taken away and its turns are being orphaned. Making the new process
   *     wait for the old one's lock would delay the announcements at the only time they are
   *     needed in bulk.
   */
  const janitor = !sweeps
    ? NOT_STARTED
    : startSweeping({
        intervalMs: config.NAP_JANITOR_INTERVAL_SECONDS * 1000,
        holdProcessOpen: role === "reaper",
        sweep: async () => {
          const result = await sweepOrphanedRequests({
            queue: deps.queue,
            steers: deps.queue,
            ...(deps.recordings
              ? { computer: { recordings: deps.recordings, sessions: deps.sessions } }
              : {}),
            // The same store and bus as everything else: the terminal event it writes is replayed
            // from the log by whoever reconnects, exactly like the ones a turn writes.
            events: deps.events,
            bus: deps.bus,
          });

          // Logged here rather than inside the sweep, for the reason the reconciliation pass is: the
          // sweep answers with values and the composition owns what is worth a line. Only when
          // something moved — in a healthy deployment every tick finds nothing, and a number that
          // climbs means workers are dying rather than settling their requests.
          if (result.orphaned.length > 0) {
            logger.warn(
              { orphaned: result.orphaned },
              "turn requests outlived their leases and were closed out; their jobs are still open",
            );
          }
          for (const failure of result.failed) {
            logger.error({ failure }, "could not close out an interrupted turn");
          }
        },
        onError: (error) => logger.error({ err: error }, "janitor sweep threw"),
      });

  const inputRecovery =
    !sweeps || !computer
      ? NOT_STARTED
      : startSweeping({
          intervalMs: 10_000,
          holdProcessOpen: role === "reaper",
          sweep: () => computer.recover(1),
          onError: () => logger.warn({}, "Computer input recovery remains pending."),
        });
  return {
    github: githubSchedule,
    catalog: catalogRefresh,
    app,
    runtime,
    registry,
    worker,
    reaper,
    janitor: {
      stop: () => {
        janitor.stop();
        inputRecovery.stop();
      },
    },
    metrics,
  };
}
