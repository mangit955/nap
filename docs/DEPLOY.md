# Deploying Nap

**Live:** the app is at <https://nap-tawny.vercel.app> and the API at
<https://nap-api.onrender.com>.

Two services and four accounts. The web app is on Vercel, the API on Render, and the
API is the one that holds all the state and spends all the money.

| Piece | Where | Notes |
|---|---|---|
| `apps/web` | Vercel | Next 16, root directory `apps/web` |
| `apps/api` | Render | This repo's `Dockerfile`, **one replica as deployed, which is a choice and no longer a rule** — see below |
| `apps/api`'s worker | Render | The *same image*, started as `bun apps/api/src/worker.ts`. Also one as deployed, also scalable |
| `apps/api`'s reaper | Render | The same image again, `bun apps/api/src/reaper.ts`, **exactly one replica** |
| Postgres | Render | `nap-db`, in the same region as the services, reached on Render's private network |
| Object storage | Cloudflare R2 | Snapshots of projects nobody is using |
| Sandboxes | E2B | Created per project, billed by the second |
| Model | OpenRouter | `openai/gpt-5.6-luna` by default |

## Render

`render.yaml` is the deployment: the three services and their database, with every secret
`sync: false`. `render blueprints validate render.yaml` checks it. It replaced an earlier
Railway deployment, whose trial accounts stopped accepting deploys or even new projects. What is
different here, and why:

- **The worker drains in 270 seconds, not 600.** Render allows at most 300 between SIGTERM and
  SIGKILL (`maxShutdownDelaySeconds`), so `NAP_DRAIN_TIMEOUT_SECONDS` has to fit inside it. A
  turn still running 270 seconds into a deploy is aborted rather than killed mid-write. Two fixed
  tails come after the drain and have to fit too: the turn worker's 10-second grace for the turns
  it aborts, then the thumbnail lane's 10-second grace for pictures in flight. 270 + 10 + 10 leaves
  about 10 seconds for closing the listener and the database connections. Between the two graces
  the worker stops listening for cancel wake-ups, which normally answers at once but is given up
  after 5 seconds, so a channel that hangs there spends half of that margin.
- **Migrations run as the worker's pre-deploy command**, once per release and before the new API
  takes traffic, not at boot. The API repeats the idempotent migration as a safeguard for manual
  deploys. The release script deploys the worker first, so its schema is ready before it boots.
  Migration `0021` runs `create extension if not exists pg_trgm` for sidebar search. Render and
  Neon let the database owner create it (it is a trusted extension since Postgres 13); a role
  that cannot fails that release's migration before anything new takes traffic. It also builds
  two partial indexes on `events`, each reading the whole table, inside the one transaction
  drizzle migrates in. That takes a SHARE lock on `events`: while they build, and until the
  migration commits moments later, every event append waits, and reads carry on. Only then does
  it take its brief locks on `users` (for a foreign key), `repository_jobs` and `projects`; the
  `ALTER TABLE`s also stop reads (the sidebar, admission, the claim), which is why they come last.
  `0022` alters `projects` again in the same transaction, just as briefly. The index on
  `sessions(project_id)` was left out of that release on purpose: an append
  updates `sessions` before it inserts into `events`, so building that index there, after the
  `events` scans, would have deadlocked with any append waiting on them. Appends no longer cycle with it, but
  deletes that cascade into `events` still do. A project deleted during the scans (deleting a
  session deletes its project) holds `projects` until the trailing `ALTER TABLE "projects"`
  deadlocks with it. A user deleted then holds `users` until the `navigation_settings` foreign key
  does, so do not run `bun run loadgen:teardown --confirm` during a release. Postgres aborts one
  side with `deadlock detected`. Usually it is the migration: it rolls back whole, `0022`
  included, so the worker's pre-deploy command fails, the release stops before anything new takes
  traffic, and the old release keeps serving. Retry it like any failed release (see
  [Release production](#release-production)): run the **CI** workflow on `main`, or the manual
  release command. Postgres checks a waiter for deadlock once, `deadlock_timeout` (a second by
  default) after it starts waiting, so a delete that began waiting less than that before those
  `ALTER`s is the one aborted instead. The migration then commits, and the person retries the
  delete.
- **`0024` is that index, in a release of its own, with `projects`' index built first.** It builds
  `projects_running_sandbox` (partial, `where sandbox_id is not null`) and then
  `sessions_project_id`, each under a SHARE lock held until the migration commits. Reads carry on;
  writes to `projects` wait for both builds, and writes to `sessions`, including every event
  append's `head_seq` bump, wait for the second. Both tables are small beside `events`, so that is
  a pause, not an outage. **The order is what keeps it deadlock-free.** Every transaction that
  writes both tables writes `projects` first: creating a project and its session, and a delete
  cascading from `users` or `projects` into `sessions`. A migration that locked `sessions` first
  could hold it while such a delete held `projects`, and each would wait on the other. In this
  order a writer either finishes before the migration reaches its table or waits behind it. It
  takes no lock on `events`, so it cannot cycle with an append the way `0021` could. This holds
  only while it migrates alone: a database still behind `0021` takes that release's locks in the
  same transaction first, and the warning above applies.
- **The release that added the sidebar card's fields and model titles (`0021`, `0022`) is read
  strictly by what it replaces.** Event payloads and the session list are strict schemas, so a
  browser tab opened before the deploy, and an API or reaper pod not yet rolled, reject what the
  new code writes: `turn.completed` carrying `diff`, the list's new fields, and the new
  `project.renamed` event. Such a tab stops refreshing the sidebar and can show a finished turn as
  still running; reload open tabs once the deploy is done. A rename served by an old API pod
  during the rollout leaves `name_source` at `seed`, so that name can still be replaced by the
  automatic title.
- **The release that added the `billing_refused` failure reason needs no ordering, and has one
  narrow window.** The reason is one more value of a strict enum, so every event written before it
  still parses, and the web app built in the same release renders it. Until the release finishes,
  a browser tab opened before it and any pod not yet rolled (API, worker or reaper) do not know
  the value: a turn the provider refuses on billing grounds in that window reaches such a tab as a
  frame it drops, so the turn reads as still running until the tab is reloaded, and an old pod
  cannot read that session's log (to replay it, or to build its next turn) until it is replaced. Only an empty key during the rollout's minutes meets it;
  reload open tabs once the deploy is done.
- **One database URL serves both connections.** Render Postgres has no pooler in front of it, so
  `DATABASE_URL` and `NAP_LISTEN_DATABASE_URL` are the same internal connection string, and the
  database accepts no connections from outside Render.
- **A hundred connections, and the three processes have to share them twice.** Every Render
  Postgres plan under 8 GB of memory, `free` included, allows 100 connections, and Postgres keeps
  3 of those for superusers. Each process opens its own pool (`NAP_API_DB_POOL_SIZE`,
  `NAP_WORKER_DB_POOL_SIZE`, `NAP_REAPER_DB_POOL_SIZE`) plus a `LISTEN` connection, and the reaper
  one more for its lock. postgres.js keeps a connection once it opens one, so a busy pool stays
  full. A release starts each new process before the old one stops, and an old replica keeps its
  pool for as long as it drains, so the budget counts every replica of every process twice, for
  one rollout at a time: start another release only once the previous one's old processes have
  exited. As deployed: 11 (API) + 28 (worker) + 6 (reaper) = 45, twice over plus the
  migration's one is 91 of 97. **A second worker does not fit**: it makes 73, twice over plus
  one is 147, and a refused connection lands on whatever asked last, a turn mid-write or the
  release's own migration.
  Scaling the worker means a plan with 200 connections (8 GB or more), smaller pools, or a pooler
  in front with `NAP_LISTEN_DATABASE_URL` on the direct endpoint. `test/connection-budget.test.ts`
  does this sum from `render.yaml` and the pool rule, and fails when the deployment stops fitting.
  The pool rule itself is in `apps/api/src/database-pool.ts`; each process logs its pool size on
  its boot line as `databasePool`.
- **The worker is the 2 GB plan.** It runs Chromium for the preview screenshots; the Kubernetes
  manifests request 1 GiB for the same process, and 512 MB is where it runs out.
- **GitHub Actions releases production after CI passes on `main`.** Render's own auto-deploys
  stay off. The `production` job deploys the worker, API and reaper in that order, then Vercel,
  using the same commit SHA throughout. See [Release production](#release-production).
- **`nap-db` is the paid `0.1c-256mb` plan, because the free one expires.** A free Render
  Postgres becomes unreachable thirty days after it is created and is deleted with its data
  fourteen days after that. It was upgraded on 2026-11-18, two days before its expiry, with
  `render pg update nap-db --plan 0.1c-256mb` (Render's newer name for `basic-256mb`; both pass
  `render blueprints validate`). The change restarted the database: for about 90 seconds the
  worker could not claim, the reaper's sweeps were interrupted and `/readyz` reported the database
  down, and all three processes reconnected their `LISTEN` on their own. Render Postgres rather
  than Neon's free tier because three processes each hold a permanent `LISTEN` connection, so a
  Neon compute never scales to zero and its free quota runs out within the month.

## Release production

Add these repository Actions secrets at
<https://github.com/mangit955/nap/settings/secrets/actions> before merging the release workflow:

- `RENDER_API_KEY`: a persistent API key from [Render Account Settings](https://dashboard.render.com/u/settings#api-keys).
  The token saved by `render login` expires and is unsuitable for CI.
- `VERCEL_TOKEN`: an access token for the team containing the `nap` project, from
  [Vercel account tokens](https://vercel.com/account/tokens). A CLI login's refreshable token
  is unsuitable for CI. Rotate the Actions secret before the access token expires.

Merging to `main` runs both CI jobs before the production job. `apps/web/vercel.json` disables
automatic Git deployments from `main`; preview branches remain enabled. The release script
uses Vercel's deployment API with an explicit SHA instead of a branch-based deploy hook, so
another merge cannot change which frontend is deployed.

`scripts/production-release.ts` checks both providers' credentials and confirms all three
Render services have auto-deploy disabled before changing anything. It also requires the worker's
Pre-Deploy Command to be `bun packages/db/scripts/migrate.ts`, read from Render's service
configuration rather than assumed from `render.yaml`. Before merging this release, set that
command on `nap-worker` in Render Settings. Triggering a deploy does not apply Blueprint changes;
without this setting, the script stops before deploying any service.

The script deploys the worker first. Its pre-deploy command applies pending migrations before
new workers boot. It waits for that deployment to be `live`, then deploys the API, waits for
`/readyz` to report `ok`, deploys the reaper, and starts Vercel. The API retains the same
idempotent migration command as a safeguard for manual API deploys.
[Render's deployment sequence](https://render.com/docs/deploys#zero-downtime-deploys) shuts down
old instances before completing the deployment, including forced termination after the shutdown
delay. Waiting for the worker deploy to complete therefore removes old claimers before the new
API can admit a plan intent. This relies on Render's lifecycle contract; fakes test the order
and wait, not the hosted shutdown behavior.

The script verifies each deployed commit and waits for Vercel to reach `READY`. Each deployment
has a twenty-minute timeout. A failed step stops the release; earlier successful steps remain
deployed. Investigate the failed service before retrying. No database rollback runs automatically.

To retry, run the **CI** workflow with **Run workflow**, selecting `main`. Releases on `main`
are serialized and newer merges cannot cancel an active release. A retry reuses a Render
deployment at the requested commit if it is live or still deploying. Vercel can rebuild the
same commit on a retry.

For a manual release, export those two credentials in your shell and run from the repo root:

```sh
bun run scripts/production-release.ts <full-40-character-commit-sha>
```

Keep Render auto-deploy off and run the manual command without a concurrent Actions release.
For a release that changes the durable event contract, follow the controlled rollout below
instead of relying on the normal rolling deployment sequence.

**A desktop build change requires a controlled rollout before merging.** A merge to `main`
automatically releases, but the release script neither publishes the E2B template nor drains
computer reservations before replacing the runtime. If `packages/sandbox/src/desktop-build.ts`
changes, complete the [desktop build rollout](#deploy-a-desktop-build-change) before merging or
starting a manual release. Publishing alone is insufficient: the new runtime also refuses to
drain input scopes on old images, so a held reservation can block the project's turns and closure.

The [Render deploy API](https://api-docs.render.com/reference/create-deploy),
[Vercel deployment API](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment),
and [Vercel Git configuration](https://vercel.com/docs/project-configuration/git-configuration)
describe the provider settings used here.

## Three entrypoints, one image

The binary is split (`docs/scaling-design.md` §4 and §13). One image, three commands:

| | Command | Serves | Executes | Replicas |
|---|---|---|---|---|
| API | `bun apps/api/src/index.ts` (the Dockerfile's default) | HTTP, WebSockets, auth, admission | nothing | as many as you like; one on Render today |
| Worker | `bun apps/api/src/worker.ts` | nothing | turns | as many as you like; one on Render today |
| Reaper | `bun apps/api/src/reaper.ts` | nothing | the idle sweep, capacity reconciliation, the rate-event sweep, the janitor, and with a GitHub App configured the GitHub sweep | **exactly one** |

All three call `bootNap` in `apps/api/src/boot.ts` and differ only by the role they pass, so
there is one composition rather than three that drift. A turn reaches a worker through
`turn_requests` and nothing else; there is no call between any of the processes.

**Deploying this needs a Render service each, and the API stops running turns without the
worker.** Same repo, same Dockerfile, same variables — what differs is the start command, and
**the healthcheck path must be empty for the two that serve nothing**, because whether a worker
is working is a question about queue depth.

**That last point is why the healthcheck is declared per role, and finding out why cost a broken
deployment.** A worker that inherits `/health` serves nothing, never answers, and the deployment
fails at the healthcheck step — **after** the process has booted correctly and logged
`worker claiming`, which is what makes it confusing: the logs show a working worker and the deploy
shows a failure.

| Service | Start command | Healthcheck |
|---|---|---|
| `nap-api` | the Dockerfile's default | `/health` |
| `nap-worker` | `bun apps/api/src/worker.ts` | none |
| `nap-reaper` | `bun apps/api/src/reaper.ts` | none |

**All three are declared in `render.yaml`, and that file is the only place they are**: the start
command (`dockerCommand`), the healthcheck (`healthCheckPath`, on the API alone), one instance each
and the shutdown grace. `render blueprints validate render.yaml` checks it against Render's schema.
`test/production-release.test.ts` reads it for the release's own claims — automatic deploys off,
and the worker migrating first — but nothing here checks the healthcheck or the replica counts, so
those are kept true by review.

One thing must be true first:

- **`NAP_EVENT_BUS=postgres`.** A worker publishing to an in-process bus announces a turn to
  nobody: every socket watching it is on the API pod. Turns would run perfectly while every
  chat pane sat still, so **the worker and the reaper both refuse to boot without it** rather
  than letting that be discovered from the browser — the reaper publishes too, when it stops a
  preview or closes out an interrupted turn. See below for the `LISTEN` pooler caveat.

**The reaper is one replica and says so twice** — `numInstances: 1` *and* an advisory lock, for the
reasons below.

Locally, `bun run dev`, `bun run dev:worker` and `bun run dev:reaper` are the three, against one
database and one `apps/api/.env`.

## Scaling: the rule that used to be here, and what replaced it

This document forbade scaling the API past one instance, and gave four reasons: the in-process bus,
the in-memory registry and queue, the per-process rate limiter, and the in-process reaper. **Four of
the five things in that list were retired outright; the fifth was moved rather than removed.** The
reaper is still exactly one — what changed is that it is now a process of its own instead of a
`setInterval` inside every API pod, which is what let the other four go. None of them was retired by
somebody deciding the risk was acceptable. The proof is a run, not a paragraph: `docs/scaling-cluster.md` is the k6 ramp to 100
concurrent turns against three API pods, two-to-four workers and one reaper, with both autoscalers
live. **Its figures live there and are not repeated here.**

| The old reason | What replaced it |
|---|---|
| **The in-process bus** — `InProcessEventBus` fanned events out to sockets inside one process, so a browser on pod A never saw a turn that ran on B | `PostgresNotifyEventBus`, under `NAP_EVENT_BUS=postgres`. The notification carries `{sessionId, seq}` and the pod reads the events out of the durable log; a 2s catch-up poll makes the notification optional for correctness. See `docs/adr/0010` |
| **The in-memory registry** — `TurnRegistry` meant a cancel landing on pod A could not reach a turn on pod B, and `isBusy` went blind | Cancellation is a row. `cancel_requested` on `turn_requests` reaches an executing turn on any pod within one lease renewal (≤15s), and a `pg_notify` after the commit makes the worker renew at once (`docs/adr/0023`); the registry survives only as the same-process fast path. **Busy** is `TurnQueue.anyLeased` — a `state = 'leased'` query — so close, delete and the idle sweep all get the same answer cluster-wide |
| **The in-memory queue** — `SessionQueue` serialised a session's turns inside one process, so two pods would run two turns for one session and the project would end up with two sandboxes | `turn_requests` plus per-session **leases**, exclusive by the partial unique index `unique (session_id) where state = 'leased'`. One in-flight turn per session cluster-wide, adjudicated by Postgres rather than by every caller remembering. See `docs/adr/0009` |
| **The per-process rate limiter** — N pods meant N times the free-tier allowance | `turn_rate_events`: one row per accepted turn, counted over a rolling hour in Postgres. `NAP_FREE_TURNS_PER_HOUR=5` means five whether one process is running or twelve. The sandbox ceiling moved the same way, to `sandbox_reservations` taken *before* creation |
| **The in-process reaper** — N pods meant N concurrent sweeps tearing the same project down twice | **Not retired: moved.** The sweeps left the API process entirely and became `apps/api/src/reaper.ts`, of which there is exactly one. That is what makes the row above it safe to scale — see below |

**The reaper is still exactly one, and that pin is permanent.** It is what snapshots an idle
project and destroys its sandbox — the only thing standing between an abandoned tab and an E2B
bill — and it also reconciles the sandbox ceiling, reclaiming slots held by a process that died
mid-creation and destroying sandboxes E2B is running that no project references. Two of them would
do all of that twice, the second teardown landing on a sandbox that is already gone. A rolling
update runs two for a few seconds whatever the replica count says, so it also takes a
`pg_try_advisory_lock` and skips any tick it does not hold.

That also rules out anything that sleeps the *reaper*: a sleeping one is not reaping while the
sandboxes it should have cleaned up keep billing. Leave app sleeping off on every service.

**What is deployed is still one API and one worker, and that is now a sizing choice.**
`render.yaml` pins each at one instance. `NAP_EVENT_BUS` is already `postgres` on all three
services — it has to be, since the worker and the reaper refuse to boot without it — so scaling
this deployment is now the one edit rather than the two it used to be. **Raising the replica count
while the bus is still `in-process` is exactly the failure the old rule described**, and nothing
will tell you: the turns run and the chat panes stop moving. That is worth remembering because the
*default* is still `in-process`; it is set here, not inherited. The multi-pod shape lives in
`infra/k8s/`, where both are set in the manifests.

The event log is durable and ordered in Postgres, so a restart loses nothing either: a client
reconnects with `?afterSeq=` and gets exactly the gap.

### Turning it on

`NAP_EVENT_BUS=postgres` swaps `InProcessEventBus` for `PostgresNotifyEventBus`. Three things to
know when you do:

- **`LISTEN` cannot go through a connection pooler.** It is session state, and a transaction
  pooler hands the next statement to whichever backend is free — so the `LISTEN` lands on a
  connection that is returned to the pool, and the process hears nothing while every query it
  runs keeps working. Behind Neon's pooled endpoint (or PgBouncer in transaction mode), set
  `NAP_LISTEN_DATABASE_URL` to the **direct** endpoint. Omit it otherwise. The reaper's advisory
  lock is session state too and uses the same variable.
- **`/readyz` gains a `listener` check and fails on it**, so a pod whose fanout has degraded to
  the 2s catch-up poll leaves the rotation while another pod's has not. `/livez` does not: the
  connection reconnects on its own, and restarting the process would only drop the sockets it
  still had. A `503` from `/readyz` with `{"checks":{"database":"ok","listener":"down"}}` means
  exactly this, and usually means the listener is going through the pooler.
- **The stop button rides on the same listener, and costs it no connection.** Cancel wake-ups
  share the socket the fanout already holds. A worker whose listener is down still stops a turn,
  at its next lease renewal rather than at once. A worker has no `/readyz`, so the only symptom
  there is a slow stop button.
- **So does claiming.** An idle worker waits for a claim wake-up on the same socket, announced
  by whatever wrote the request, and otherwise asks the queue only every
  `NAP_WORKER_FALLBACK_POLL_SECONDS` (5 s). That is about 0.2 claim queries a second per idle
  worker, down from 10. While the listener is down, which the event bus's echo detects, the
  worker polls every 100 ms as it used to, so turns still start promptly and the database pays
  the old idle load. Broadcasts coalesce at a 100 ms minimum round gap; a worker's own
  completion refills immediately. During the existing worker-first rollout, old API/reaper
  writers do not announce yet, so new workers can start turns up to one fallback interval late.
  Keep the release script's deployment order for event compatibility. See `docs/adr/0027`.
- **And so does the session list.** Every writer of something a session card draws (a turn
  queued, started or finished, a rename, a pull request, a shelf change) sends the owner's user id
  on `nap_session_list` after its commit; every API pod hears it and tells that user's
  `/ws/account` sockets, and their tabs read `GET /sessions` again. A tab whose socket is down reads
  every 10 s as it always did, and one whose socket is up reads at least every 5 minutes anyway. A
  pod whose listener stops delivering (the event bus's echo, as for claims) closes its
  `/ws/account` sockets at their next heartbeat and refuses new ones, so its tabs go back to the
  10 s read: a deaf listener costs the old load and up to one heartbeat of staleness. A drop too
  short for the echo to notice is caught by the reconnect itself: every account socket on that pod
  is told its list changed, once. Either deployment order is safe: an old
  API has no `/ws/account`, so a new web app's tabs keep the ten-second read against it, and an old
  web app never opens one. While the reaper is still the old image (it rolls after the API), what it
  writes (auto-settle, a reclaimed turn) is announced by nobody, and tabs see it at their 5-minute
  read; that ends when the reaper rolls. Those sockets count toward `nap_ws_connections` like any other, so a
  workspace tab now holds two.

### What each process scales on

Not CPU, for either of them, and for the same reason in two shapes: a turn is almost entirely
waiting on the model and the sandbox, and an idle socket costs a file descriptor.

| | Signal | Bound |
|---|---|---|
| Worker | **Queue depth** — `count(*) from turn_requests where state in ('queued','leased')`, divided by one pod's worth of work. KEDA's `postgresql` scaler, because a plain HPA cannot read Postgres | `maxReplicaCount` is derived from `NAP_MAX_SANDBOXES_TOTAL`, so **no autoscaler decision can outrun the thing that bounds the bill**. At the base ConfigMap's ceiling that derivation puts min and max both at 2, so the scaler is correctly wired and has nothing to move until the ceiling is raised |
| API | **Open sockets** — `nap_ws_connections`, through Prometheus and prometheus-adapter, with CPU as a secondary trigger | Nothing but the replica count; API pods spend no money |

`infra/k8s/base/scaledobject-worker.yaml` and `hpa-api.yaml` are those two, they carry the actual
targets and windows, and `infra/k8s/README.md` says what each one guards — **read the values there
rather than from a copy here.** The shape worth knowing without opening them: the way up is quick
and the way down is slow, because removing a worker mid-turn is the same event as losing one and
scaling in an API pod costs every socket on it a reconnect.

### What happens when a pod goes away

A worker between `SIGTERM` and exit **drains**: it stops claiming, keeps renewing the leases it
already holds so the janitor does not orphan progressing work, and waits out
`NAP_DRAIN_TIMEOUT_SECONDS` for the turns in flight. Past that the rest are aborted through their
`AbortController` — a clean stop that commits nothing and closes each job *abandoned*, never a
kill.

**The platform's grace period must comfortably exceed that timeout**, or the drain is a kill and
every turn in flight costs a human a reopen. The Kubernetes manifests set
`terminationGracePeriodSeconds: 900` around a 600-second drain, and the pairing is asserted in
`test/k8s.test.ts` rather than left to whoever edits one of them. The load run demonstrated the
*mechanism* at a much shorter drain than the manifests' — it scaled workers away mid-plateau with
turns in flight and lost none of them — which is evidence that draining works, and not evidence
about the 900-around-600 arithmetic itself.

**On Render that grace period is `maxShutdownDelaySeconds`, and Render caps it at 300 seconds**, so
`render.yaml` gives the worker the whole 300 and shortens its drain to 270 to fit inside it — the
arithmetic is under [Render](#render). A grace period shorter than the drain makes `SIGTERM` a kill:
the worker stops claiming, renews its leases, and is killed mid-sentence anyway. The turns in flight
are then the janitor's problem rather than the drain's — they are recovered, but each one costs
somebody a reopen, on every deploy.

An API pod is cheaper: stop accepting, close each socket with a normal close code, exit. Clients
reconnect with `?afterSeq=` and lose nothing, because the log is the delivery.

A worker that dies *without* a `SIGTERM` is the janitor's: past the lease's grace window it marks
the request `orphaned` and writes the terminal event the interrupted turn never got, so the chat
pane is told rather than spinning. It never requeues — nothing re-executes with nobody watching.

## Repair ownership rollout

The worker now writes `user.message.payload.repair`. Old strict API, fanout, reaper and worker
readers cannot read those durable rows. Browser tabs are different: the new API sends legacy-safe
prompts unless a socket opts in with `repairOwnership=1`, including replay and reconnect. Existing
tabs need no refresh for this field. New web assets alone are not the compatibility barrier.
There is no database migration. Keep the same database and event log throughout.

These steps were written for the retired Railway deployment; on Render, follow the same order as
the [usage cache split rollout](#usage-cache-split-rollout) below. Use a controlled
service-by-service release, not simultaneous Git auto-deploys:

1. Disable automatic deploys for `nap-api`, `nap-reaper` and `nap-worker` in their service source
   settings for this release. Record the deployed commit for each and the release commit. Keep
   the worker on its old commit while deploying the release to `nap-api` and `nap-reaper` through
   each service's Deploy action. Wait for the API health check, reaper startup and termination of
   every old API/reaper deployment. Check all regions/replicas, not only the active deployment
   badge. API shutdown closes old sockets; reconnects reach the compatible projection.
2. Remove the active old `nap-worker` deployment through its deployment menu. Preserve the
   configured 900-second draining grace; the worker stops claiming on SIGTERM and renews held
   leases during its 600-second drain. Wait until every old worker instance has exited. If a
   worker is killed or its status is uncertain, keep new workers stopped, resolve its process
   status, and let the updated janitor finish expired leases. Do not treat an elapsed timer or
   an empty queue alone as evidence that an old reader has exited.
3. With all API/reaper instances on the release and no old worker alive, manually deploy that
   exact release commit to `nap-worker`. Queued admissions can wait during this pause; they are
   not requeued or replayed. Confirm the worker startup identifies the release before restoring
   automatic deploys. Deploy the matching web assets on Vercel. Old and new browser tabs remain
   supported by socket projection.
4. Check a session's replay in an old tab and a refreshed tab, including a repair prompt and
   reconnect cursor. Record process identities and results in the release record. These steps
   are a rollout procedure, not a claim that this deployment has been exercised.

For the repository's Kubernetes deployment, the equivalent commands below use the existing
Deployments and KEDA object. Set `NAP_RELEASE_IMAGE` to the immutable image digest for this
release. Do not apply the whole kustomization during this sequence, since it would update all
roles together. Pause any external GitOps controller for these objects first.

```sh
kubectl -n nap set image deployment/nap-api api="$NAP_RELEASE_IMAGE"
kubectl -n nap rollout status deployment/nap-api --timeout=180s
kubectl -n nap set image deployment/nap-reaper reaper="$NAP_RELEASE_IMAGE"
kubectl -n nap rollout status deployment/nap-reaper --timeout=180s
kubectl -n nap get pods -l app.kubernetes.io/name=nap -o wide
# Confirm every old API/reaper pod has terminated before proceeding.
kubectl -n nap delete scaledobject nap-worker
kubectl -n nap scale deployment/nap-worker --replicas=0
kubectl -n nap wait --for=delete pod -l app.kubernetes.io/component=worker --timeout=960s
# Confirm no old worker pod is running, including terminating or unreachable nodes.
kubectl -n nap set image deployment/nap-worker worker="$NAP_RELEASE_IMAGE"
kubectl -n nap scale deployment/nap-worker --replicas=2
kubectl -n nap rollout status deployment/nap-worker --timeout=180s
kubectl apply -f infra/k8s/base/scaledobject-worker.yaml
```

Use the deployment's recorded worker replica target if it differs from the base manifest's two.
Do not advance after a failed barrier. Once any new metadata is durable, rollback must retain
compatible backend readers. A prior binary that rejects the field is not a safe rollback image;
stop producers and roll forward with compatible readers instead of deleting event payloads.
The activity observation semantics and legacy recovery limits are in
[ADR-0017](adr/0017-repair-prompts-record-request-ownership.md).

## Usage cache split rollout

The worker now writes `cacheWriteTokens` and `cacheReadTokens` into the usage of `turn.completed`,
`subagent.completed`, `compaction.completed` and `compaction.failed` whenever a model reports cached
input, which is most turns. Old rows parse in the new readers, but an old API, reaper or worker
rejects a new row, as with repair ownership above. Browser tabs are covered the same way: the new
API strips the cache fields from every frame unless the socket opts in with `usageCacheSplit=1`,
which the new web client sends, on replay, reconnect and live frames alike. Open tabs need no
refresh. There is no database migration.

So the order is reader first, exactly as in the [repair ownership rollout](#repair-ownership-rollout):
every API and reaper instance on the release before a new worker claims anything. Its steps and
rollback rule were written for the retired Railway deployment; the paragraph below is the same
order on Render.

Production is on Render, and its normal release deploys the worker *first*
([Release production](#release-production)), which is the wrong order for this change. Hold the
automatic release by putting `[skip ci]` in the merge commit's message, so no workflow runs for
that push and no secret is touched. Then, from Render, deploy that commit to `nap-api` and wait for
`/readyz` and for its old instances to exit; then the same for `nap-reaper`. Then deploy it to
`nap-worker`. Render starts the new worker before it signals the old one, and until then both
can claim: an old worker that picks up a session the new one has already run fails that turn on
the new usage fields, and a resend succeeds. Once signalled, the old worker claims nothing. Merge
nothing else to `main` until this release has finished, since that merge would run the normal
worker-first release while old readers are still up. Finally run the
**CI** workflow on `main` with **Run workflow** while `main` is still that commit: the release
script finds all three services live at it, reuses them, and deploys the web at the same SHA. Do
not use the manual release script for this change, since it deploys the worker first. See
[ADR-0034](adr/0034-the-turn-budget-is-denominated-in-what-is-billed.md).

## Review usage rollout

The worker now writes a `review.completed` event after each review of an imported repository's job
([ADR-0036](adr/0036-a-reviewer-checks-the-claim-and-only-what-it-ran-can-block.md) D5), carrying
the review's token usage. Old strict readers reject an event type they do not know: an old API
would fail to replay that session, an old reaper to sweep it, and an old worker to run its next
turn. Browser tabs need nothing: a tab from before this change drops a frame it cannot parse and
carries on, and the event draws nothing in the transcript anyway. There is no database migration
and no new env key.

So readers go first. Follow every step of the
[usage cache split rollout](#usage-cache-split-rollout), with this change in its place:

1. Merge with `[skip ci]` in the merge commit's message, to hold the worker-first automatic release.
2. From Render, deploy that commit to `nap-api`, and wait for `/readyz` and for its old instances to
   exit. Then the same for `nap-reaper`. Then `nap-worker`. Render starts the new worker before it
   signals the old one, so for that moment an old worker can claim a session that already has a
   `review.completed` row and fail that turn; a resend succeeds.
3. Merge nothing else to `main` until this release has finished.
4. Run the **CI** workflow on `main` with **Run workflow** while `main` is still that commit. It
   finds the three services live at it, and deploys the web, whose `/docs` changed, at the same
   SHA. Skipping this leaves the web on the old commit and CI never run on the new one.

Until every reader is on the release, a session whose job was reviewed by a new worker cannot be
opened from an old API instance. Once a `review.completed` row exists, do not roll a reader back past
this change; roll forward instead.

## Review findings rollout

A passed `review` check in `verification.completed` now carries an optional `findings`
array beside its `output`, so the draft pull request of a public repository can show what the
reviewer said without what its commands printed. Only the worker writes it. Old rows parse in the
new readers, but `VerifiedCheckSchema` is strict, so an old API, reaper or worker rejects a row that
has it: an old API fails to replay that session, an old reaper's janitor retries it on its next
tick, and an old worker fails the turn that reads it. Browser tabs need nothing: an old tab drops
the frame it cannot parse, so a job card can miss its checks until the tab is reloaded. There is no
database migration and no new env key.

So readers go first, with the same steps as the [review usage rollout](#review-usage-rollout):
merge with `[skip ci]`, deploy that commit from Render to `nap-api`, then `nap-reaper`, then
`nap-worker`, merge nothing else meanwhile, and run the **CI** workflow on `main` to publish the
web, whose `/docs` changed, at the same SHA. Once a row with `findings` exists, do not roll a reader
back past this change; roll forward instead.

## Turn budget rollout

A `turn.failed` with reason `budget_exceeded` now carries an optional `budget`: `steps`, `tokens` or
`context`, for the limit it hit. Only the worker writes it, and every turn that runs out of a budget
writes it. Old rows parse in the new readers, but the payload is strict, so an old API, reaper or
worker rejects a new row, as in the [review findings rollout](#review-findings-rollout). Browser
tabs are covered as in the [usage cache split rollout](#usage-cache-split-rollout): the new API
strips `budget` from every frame unless the socket opts in with `turnBudget=1`, which the new web
client sends, so an open tab still sees its turn end. There is no database migration and no new env
key.

So readers go first, with the same steps as the [review usage rollout](#review-usage-rollout):
merge with `[skip ci]`, deploy that commit from Render to `nap-api`, then `nap-reaper`, then
`nap-worker`, merge nothing else meanwhile, and run the **CI** workflow on `main` to publish the
web at the same SHA. Once a row with `budget` exists, do not roll a reader back past this change;
roll forward instead.

## Viewer keep-warm rollout

Migration `0023` adds a nullable `projects.viewed_at`. It is one `ALTER` on one table with no
default, so it rewrites nothing and cannot deadlock the way `0021` can, though it does queue behind
a long transaction on `projects`. The normal worker-first release is the right order. The
migration runs first. An old API or reaper never reads the column. A new reaper reads `null` until
a new API writes it, and reaps exactly as before. The web goes last, so no tab sends `viewing` to
an API that does not know it. If one does, during a manual deploy, that API answers with an
`error` frame, which the client ignores. Nothing breaks, and the project is reaped as it was
before the change.

## First deployment

### 1. The database and the three services

Create a Blueprint from `render.yaml` in Render's dashboard, pointed at this repository. It
creates `nap-db` and the three services from it — the Dockerfile, the start commands, one instance
each, the healthcheck on the API alone, and `DATABASE_URL` and `NAP_LISTEN_DATABASE_URL` wired to
the database. What it deliberately does not carry is the credentials, which are `sync: false`
there, so Render asks for each once, when the Blueprint is first created:

```
E2B_API_KEY
OPENROUTER_API_KEY
BETTER_AUTH_SECRET        openssl rand -base64 32 — a fresh one, not the dev value
NAP_KEY_ENCRYPTION_SECRET openssl rand -base64 32 — must decode to exactly 32 bytes
R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
```

`NODE_ENV`, `NAP_API_URL`, `NAP_WEB_ORIGIN` and `NAP_EVENT_BUS` are in the file rather than here,
because none of them is a secret and all four are things a reader should be able to see without
opening a dashboard.

Migrations are deliberately not run at boot: three processes racing one schema change is bad
enough at one replica each and worse at a dozen, and a schema change is a decision rather than a
side effect of a restart. They are the worker's `preDeployCommand` instead, once per release (see
[Render](#render)). On Kubernetes it is `infra/k8s/base/job-migrate.yaml`, for the same reason.

The app listens on `PORT` where it is set and on 3001 otherwise, and Render sets `PORT` itself, so
nothing in `render.yaml` names a port.

Optionally `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` and the Google pair — both halves or
neither, or boot refuses. Without them those buttons are not offered and email sign-in and
the demo door still work.

**Before deploying the model-lines release, remove `NAP_ALLOWED_MODELS` and `NAP_MODEL` from every
service in the Render dashboard.** People now pick a model line and each turn runs its newest
working version from OpenRouter's catalog, which the API process refreshes hourly from a snapshot
in the repo (`apps/api/src/models/model-catalog.ts`); a process with either variable still set
refuses to boot rather than ignore it. `NAP_MODEL_PINS` holds a line on one version without a
deploy. Moves, lines with no usable version, and new families OpenRouter lists are logged by the
API process. The release adds a nullable `effort` column to `turn_requests` and `turn_steers`
(`0025`), and its `/models` answer has a new shape, so deploy the API and the web app together.
Roll the worker before the API: rows this API admits name new
versions (`anthropic/claude-opus-5.5`) and an effort, and an older worker would spell the first
wrong for an Anthropic key, treat it as text-only, and drop the second. The reaper can follow the
API because it does not use the model or effort columns. Deploy the API before the
web app: the new API reads an older tab's exact model ids as their lines, while the new web app
sends an `effort` the older API's steer route refuses. Between the two, a tab whose `/models`
answer did not parse hides the picker and runs on the server's default until it is reloaded.

`NAP_MODEL_BASE_URL` stays unset in production, which keeps model calls on OpenRouter's own host.
It exists to point a deployment's own model client at another Messages endpoint — a local Ollama,
or a proxy — without changing code; `apps/api/.env.example` shows the Ollama settings. It moves
only the turns the deployment pays for, which in the web app are the free tier's (`NAP_FREE_MODEL`);
a key a user saved to their account always goes to its own vendor. With it set, the API never asks OpenRouter's catalog, so model lines stay on the versions the committed snapshot names. It must be the API root (a
trailing `/v1` fails boot), and the boot line names it when it is set.

Two ways to get this wrong, both quiet:

- **`NAP_WEB_ORIGIN` must match the browser's origin exactly** — no trailing slash, and
  `https`. CORS compares it verbatim, and a mismatch reads as "the API is down".
- **An empty variable is not an unset one.** `GITHUB_CLIENT_ID=` fails boot with
  *"expected string to have >=1 characters"*. Leave optional variables out entirely — including
  `NAP_CHROME_PATH`, which the image sets and a blank platform variable would shadow.

**They must be one site** — under `NODE_ENV=production` every process refuses to boot otherwise.
[One site for both halves](#one-site-for-both-halves) says why, and gives the values.

### 2. The web app on Vercel

**The project's Root Directory must be `apps/web`.** It is a project setting rather than
anything a file in the repo can say, so `vercel link` alone does not set it — the CLI
answers *"No Next.js version detected"*, because it is looking at the workspace root, whose
`package.json` has no `next` in it. Set it in the dashboard, or:

```bash
curl -X PATCH "https://api.vercel.com/v9/projects/<projectId>?teamId=<teamId>" \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"rootDirectory":"apps/web","framework":"nextjs"}'
```

Two more things that only show up on a first deployment:

- **A `vercel.json` writes itself into the project's saved settings**, and those outrank a
  later file. A `buildCommand` that was right for one layout and wrong for the next will
  keep being used after you delete it; clear it with the same PATCH, setting
  `buildCommand`, `installCommand` and `outputDirectory` to `null`.
- **`.vercelignore` is not optional here.** The CLI uploads the whole workspace — which is
  correct, since `apps/web` imports `@nap/shared` by source and would not build alone — and
  without that file it also uploads a gigabyte of `node_modules` and any local `.next`,
  which fails on Vercel's 100MB limit.

`apps/web/vercel.json` runs the install from the workspace root with `--ignore-scripts`,
for the same reason the Dockerfile does: the root `prepare` script wants a git repository.

Two variables, both inlined at build time — changing either needs a redeploy, not just a
restart:

```
NEXT_PUBLIC_API_URL     https://nap-tawny.vercel.app/backend
NEXT_PUBLIC_API_WS_URL  wss://nap-api.onrender.com
```

`wss://`, not `ws://`: a page served over https may not open an insecure socket.

**Web Analytics and Speed Insights each need turning on in the project's dashboard** (its
Analytics and Speed Insights tabs, *Enable*). The root layout already renders both, but Vercel
serves their scripts (`/_vercel/insights/script.js` and `/_vercel/speed-insights/script.js`
unless the build is given other paths) only once a feature is on. Until then the browser gets a
404 there, the console says so, and nothing is counted. A deployment made before a feature was turned
on serves no script for it either: deploy again afterwards.

### 3. OAuth callbacks

better-auth builds redirect URIs from `NAP_API_URL`, so each provider's app needs
`https://nap-tawny.vercel.app/backend/api/auth/callback/github` (and `/google`).

## One site for both halves

The browser must see the app and the API as one site, or the session cookie is third-party —
and **Safari and Brave drop third-party cookies whatever `SameSite` says**: `POST
/api/auth/sign-in/*` answers 200, the identity row is written, the browser refuses the
`Set-Cookie`, and every request after it is a 401. Chrome and Firefox are fine, which is how it
went unnoticed while the app was on `vercel.app` and the API on `onrender.com` (and `railway.app`
before that), until #86. **Every process now refuses to boot under `NODE_ENV=production` when
`NAP_API_URL` and `NAP_WEB_ORIGIN` are two sites**, and `test/same-site.test.ts` fails CI when
`render.yaml` says they are. `apps/api/src/auth/cross-site.ts` decides what counts as one site.
Both public URLs must use HTTPS. Production images allow HTTP only when both URLs use the same
loopback host, as the local kind clusters do.

**As deployed, the API is published under the web app's own origin.** Both halves are on free
hosts, and a free `vercel.app` name cannot have an `api.` sibling on Render, so
`apps/web/vercel.json` forwards `https://nap-tawny.vercel.app/backend/*` to
`https://nap-api.onrender.com/*` and the browser never talks to Render's host for anything with a
cookie. What that costs, each of which the code already accounts for:

- **`NAP_API_URL` is the public address, path and all** — `https://nap-tawny.vercel.app/backend`.
  OAuth redirect URIs are built from it, so the provider sends the browser back through the
  proxy, where the cookie is. better-auth takes a base URL with a path as the whole of it, so
  `apps/api/src/auth/public-url.ts` gives it `…/backend/api/auth` and shows it each request at
  the address the browser used; `apps/web/src/auth/auth-base-url.ts` does the same for the client.
- **The forward must never cache.** It carries every authenticated response, and a cached one is
  somebody else's: `x-vercel-enable-rewrite-caching: 0` on `/backend/*`, asserted by
  `test/same-site.test.ts`.
- **Vercel does not forward WebSocket upgrades**, so the event stream still connects to
  `wss://nap-api.onrender.com/ws`, where the cookie is not sent. The page first asks for a
  **stream ticket** over the proxy and carries it in the socket's query string —
  `apps/api/src/auth/stream-ticket.ts`.
- **Vercel waits 120 seconds for a first byte**, the same as the API's own request limit.
- GitHub's webhooks can stay on Render's host: they carry no cookie.

The variables, then: `NAP_API_URL=https://nap-tawny.vercel.app/backend` and
`NAP_WEB_ORIGIN=https://nap-tawny.vercel.app` on all three Render services;
`NEXT_PUBLIC_API_URL=https://nap-tawny.vercel.app/backend` and
`NEXT_PUBLIC_API_WS_URL=wss://nap-api.onrender.com` on Vercel. The OAuth callbacks are
`https://nap-tawny.vercel.app/backend/api/auth/callback/github` for sign-in, and
`https://nap-tawny.vercel.app/backend/github/callback` (setup: `…/backend/github/setup`) on the
GitHub App.

**With a domain of your own, the proxy is unnecessary**: `nap.<domain>` on Vercel and
`api.<domain>` on Render are one site, `NAP_API_URL=https://api.<domain>`, the WebSocket carries
the cookie itself, and the rewrite in `vercel.json` can go.

Check a deployment with `curl -si -X POST https://nap-tawny.vercel.app/backend/api/auth/sign-in/anonymous
-H "Origin: https://nap-tawny.vercel.app" | grep -i set-cookie`, which should say `SameSite=Lax`,
then sign in from Safari by every method — the social path has no in-app check, so a failure there
lands on `/sign-in?expired=1` rather than saying why.

**Never `Partitioned`.** On two sites it looks like the right companion to `SameSite=None`,
and it breaks OAuth completely. A partitioned cookie is keyed to the top-level site that was
open when it was set, so the `state` cookie written during the authorize POST is filed under
the *app's* site; the provider's callback is a top-level navigation to the *API's* site, a
different partition, where the browser does not send it. better-auth sees a state cookie that
never came back and refuses with `state_security_mismatch`, which arrives as
`…/?error=state_mismatch`. It was shipped that way once and found by trying to sign in with
GitHub.

## What a public URL costs

**By default a deployment pays for nobody.** `NAP_FREE_MODEL` is unset, so a caller with no API
key of their own — a demo visitor or a signed-in account that skipped the key step — is refused
every turn, test, steer, project start, project open and repository import, and offered the key
form instead (`apps/api/src/turns/model-access.ts`). A worker refuses such a request too if one
was queued before. The demo door (`NAP_ALLOW_DEMO=true`) still hands out a throwaway identity;
what it can run is this variable's question. Callers with their own key pay their own model
bill; their sandbox time is still this deployment's, which is what the ceilings below bound.

Setting `NAP_FREE_MODEL` opens a free tier on that one exact model, never a line, paid for by this
deployment at `NAP_EFFORT` — a `:free` model costs no tokens but still costs the sandbox it runs in. Then these ceilings are
the reason it is affordable, and they are worth setting deliberately rather than inheriting.
Demo identities cost nothing to mint, so only the total below bounds the bill:

- `NAP_FREE_TURNS_PER_HOUR=5`, `NAP_FREE_MAX_SANDBOXES_PER_USER=1` — per visitor.
- `NAP_MAX_SANDBOXES_TOTAL=10` — **everybody together, across every replica**. It is a count
  of rows in Postgres, reserved under a lock at the moment a sandbox is created, so it means
  the same number whether one process is running or six. This is the only one that bounds
  total spend; the per-user limits multiply by the number of users. Ten concurrent E2B
  sandboxes is ten times the burn rate of one.
- `NAP_REAP_IDLE_MINUTES=10` — how long an abandoned project keeps costing money. The same
  tick reconciles the ceiling, so a slot leaked by a crash comes back within minutes rather
  than waiting for a deploy.
- `NAP_VIEWER_KEEP_WARM_MINUTES=60` — the most a project that is only being *looked at* keeps
  its sandbox past its last turn. A visible workspace tab counts as activity, so somebody reading
  their code or using the preview is not reaped mid-session; a visible tab nobody is sitting at
  counts too, and this is what bounds it. Worst case per sandbox is this long past the last turn,
  plus one reaper tick; a tab that goes hidden or closes earlier is reaped one idle limit after its
  last signal, as before. Must be at least `NAP_REAP_IDLE_MINUTES`; equal to it turns viewing off.
- `NAP_WORKER_CONCURRENCY=25` — how many queued turns *one worker* runs at once. Not a
  ceiling on spend, which is what the three above are: turn it down when a pod is the
  bottleneck, not when the bill is. A turn that cannot be claimed waits in `turn_requests`
  rather than being refused, so this changes latency and never who gets in. The default is
  derived in `docs/scaling-baseline.md` and deliberately below what that run licenses.
- `NAP_API_DB_POOL_SIZE=10`, `NAP_WORKER_DB_POOL_SIZE` (unset: `NAP_WORKER_CONCURRENCY` + 2),
  `NAP_REAPER_DB_POOL_SIZE=4`: how many database connections each process may open. Not a
  ceiling on spend, but they share one: the database's connection limit, which one rollout
  needs twice over, every replica of every process (see [Render](#render)). The worker's must be more than its concurrency or it refuses to
  boot, since every turn may be mid-transaction at once and its lease renewals still need a
  connection. Raising `NAP_WORKER_CONCURRENCY` raises the worker's pool with it.
- `NAP_CAPTURE_CONCURRENCY=1` — how many browsers a worker may have open at once. Every
  committed turn asks for a picture unless it was stopped or has a repair still to come, so
  this is *not* the worker's concurrency: unbounded it
  would be 25 simultaneous Chromiums in one container, and an OOM kill costs every turn in
  flight rather than a thumbnail. Pictures are taken after the session's lease goes back, so
  a slow browser delays a picture and never a follow-up message. At most `NAP_WORKER_CONCURRENCY`
  projects wait for one. A project already waiting has its place taken over by its newer request;
  a new project's request past that cap is dropped. A shutdown drops the queue.
- `NAP_DRAIN_TIMEOUT_SECONDS=600` — how long a worker being taken away waits for the turns it
  is already running before aborting them. Keep it inside the platform's grace period.
- `NAP_WORKER_FALLBACK_POLL_SECONDS=5` — how often an idle worker that can hear claim wake-ups
  asks the queue anyway, which is the most a lost wake-up delays a turn. At most 30, because the
  claim loop coming round is also the worker's liveness heartbeat. A worker that cannot hear
  polls every 100 ms whatever this says.
- `NAP_REAP_INTERVAL_SECONDS=60` — how often the reaper looks. The idle sweep and the janitor
  tick separately, on purpose: an idle project can wait a minute to be put away and a chat pane
  waiting on a turn that will never finish cannot.
- `NAP_JANITOR_INTERVAL_SECONDS=15` — how often to look for turns whose worker died holding
  their lease. Not a ceiling on anything: it is how long somebody watching an interrupted turn
  waits to be told, on top of the lease and its grace window. The grace itself is a fence and is
  not configurable — shortening it is what would allow two writers on one session.

## Verifying a deployment

```bash
curl https://nap-api.onrender.com/health          # 200, every check "ok"
NAP_API_URL=https://nap-api.onrender.com bun run acceptance --keep
```

`apps/api/scripts/acceptance.ts` drives the six steps of `docs/PLAN.md` §6 over the same
HTTP and WebSocket surface a browser uses, and `--keep` prints a preview URL it has polled
for a 200 first. On Luna it costs a few cents.

`/health` answers **200 even when degraded**, on purpose: a non-2xx is how a platform
decides to restart or de-register a process, and neither helps when the thing that is down
is Postgres. Read the body, not the status.

That is the right answer for a human, and for a single instance with nowhere else to send the
traffic. It is the wrong one for an orchestrator with other pods to hand it to, which is why two
other endpoints exist — the Kubernetes probes use them, and Render's healthcheck stays on
`/health`:

| Endpoint | Answers | Meant for |
|---|---|---|
| `/livez` | 200, touching no dependency | a `livenessProbe` |
| `/readyz` | **503** when Postgres is unreachable, 200 otherwise | a `readinessProbe` |
| `/health` | 200 with a body naming each dependency, degraded or not | a person, and `curl` |

Why each answers what it does — and why readiness watches Postgres but not the sandbox
provider — is in `docs/gotchas/api.md`.

## Screenshots

A project's picture, shown behind the preview pane's put-away and start-up screens, is the app
itself, taken at the end of the last turn that changed it. That needs a browser in the image, so `Dockerfile` installs Debian's
`chromium` and sets **`NAP_CHROME_PATH=/usr/bin/chromium` itself**. Do not set it as a platform
variable: the binary and the path to it are one fact, and a variable can drift from the image
that has to satisfy it.

It costs about a gigabyte of image — chromium is ~370MB and drags in mesa and libllvm for a GPU
stack it never uses. Runtime memory only moves while a capture is in flight, which is a second or
two per turn, and `NAP_CAPTURE_CONCURRENCY` is what stops a worker running twenty-five of them at
once — but it is the reason this was off at first.

**A missing browser is not an error anywhere.** Capture returns a typed failure, the turn
succeeds regardless, the thumbnail route 404s and the preview pane's put-away and start-up
screens show with no picture behind them. So the way to tell which state you are in is the boot line: `bun`'s log at
startup carries `screenshots: "on" | "off"`. If it says `off`, the image lost its Chromium —
nothing else will tell you, because every layer below is designed to shrug.

## The other deployment: Kubernetes

`infra/k8s/base/` is the same three processes as manifests — API pods behind a Service and an
Ingress, worker pods behind nothing, and one reaper — with `infra/k8s/README.md` as the map and
each file's own header as the reason it is shaped that way. It is where a deployment goes when one
Render instance per process stops being enough; Render remains what is live today.

Four things there are easy to get wrong, and every one of them fails without an error:

- **Probes go to `/livez` and `/readyz`, never `/health`.** `/health` answers 200 while degraded on
  purpose, so a probe on it never takes a broken pod out of the rotation.
- **The ingress must be more patient than the application.** The socket pings every 30s and gives
  up at 150. A proxy that expires first cuts healthy connections from the middle, silently — on a
  kind cluster a 10s timeout kills an idle socket in ten seconds. ingress-nginx's 60s default
  survives, but only on the back of that 30s ping: the margin is one missed ping, and the
  application's window is what should decide.
- **The worker's grace period must comfortably exceed `NAP_DRAIN_TIMEOUT_SECONDS`** — 900 around
  600 — or a rolling restart is a kill, and every turn in flight costs a human a reopen.
- **Migrations are a Job you run, never a pod's boot.** A dozen replicas racing one schema change
  is the reason nothing here migrates at startup.

Those four, and the reaper being singular, and no credential appearing in a manifest, are asserted
in `test/k8s.test.ts` rather than left to review — each one against a synthetic manifest that
breaks it, since a check nobody has watched fail is not known to work.

Three claims a file cannot make are checked by running it: `infra/k8s/proof/run.sh` brings up a kind
cluster at API 3 / workers 2 / reaper 1 and confirms that a turn submitted to one pod completes and
streams to a socket on another, that a cancel pressed on one pod stops a turn on a worker well inside
a renewal, and that a rolling restart of the API loses no events. The pods
there run `apps/api/scripts/cluster-proof.ts` — the same composition and the same Postgres fanout,
with a scripted model and an in-memory sandbox — so the run costs nothing and proves nothing about
E2B or OpenRouter, which is what `bun run acceptance` is for.

`infra/k8s/load/run.sh` is the same cluster with both autoscalers live and the k6 ramp against it;
what that run measured, and which of the design's invariants it did and did not demonstrate, is
`docs/scaling-cluster.md`. **Quote a scaled figure from there and nowhere else.**

## Things that are not deployed, deliberately

- **The integration suite.** It spends real money and stays a manual, local step.

## GitHub repository connections

Register a separate GitHub App and configure all six `NAP_GITHUB_*` variables on the API,
workers and reaper. On Render they are `sync: false` in `render.yaml`, so they are set on the
services like the other credentials; on Kubernetes they go in `nap-secrets`, where
`infra/k8s/base/secret.example.yaml` lists them commented out. Apply migrations 0009 and 0010 before
starting the updated processes. The container includes Git for the server broker. Run the reaper for
signed webhook processing and the PR refresh that catches missed deliveries. The exact URLs, permissions, setup steps and rollout limits are in
[GitHub integration](github-integration.md). The existing `GITHUB_CLIENT_*` sign-in app and
model-provider credentials have separate purposes.

## Computer capability rollout

The boot composition supplies the scoped exec desktop and recording adapter, the durable Postgres input reservation store, coordinator, and already-required auth secret. Migration 0016 must be applied before enabling these workers or owner input. New claims exclude every reserved project. The reaper runs bounded input recovery separately from idle teardown. VNC remains view-only; owner input uses the authenticated API and is excluded while any project session has a lease. Stream credentials never enter events. Deploy strict event readers and owner media routes before producing `test.recording` events.

The desktop image is a separate manual publication. Prepare and review it with `bun run --cwd packages/sandbox template:build --prepare`; publishing requires explicit paid mode, the target alias, the prepared directory and its reviewed manifest hash. Publication refuses a prepared image whose build is not the checkout's `DESKTOP_BUILD`, and prints the build it published. Preparation selects two vCPUs and `DESKTOP_MEMORY_MB` (2,048 MB), and publication refuses a prepared directory of any other size. An integrated run with a real app peaked at 915 of 976 MiB on the earlier 1-GiB machine ([computer use](computer-use.md#verified-on-a-vm)), which is why it doubled. A later run against the hosted deployment peaked at 973 of 1,983 MiB on the 2-GiB machine ([on the hosted deployment](computer-use.md#on-the-hosted-deployment-at-2-gib)). No run establishes capacity for larger applications.

Existing VMs do not receive a rebuilt template. A project with no held computer reservation can close and reopen through the ordinary snapshot/restore flow to get a fresh machine. A held reservation blocks that flow; use the rollout below before replacing its matching runtime. Do not destroy an active workspace to install the desktop. Recording media survives VM teardown in object storage, behind owner authorization, and project deletion derives its possible keys from durable test starts.

### Deploy a desktop build change

The build check covers every driver command, including `closeAndDrain`. A new runtime cannot
obtain a drain proof from an old-image scope. Preserve the old matching reaper until every held
scope has drained; otherwise those reservations remain recovery pending and exclude project
turns and closure even after the template is republished.

Before any `DESKTOP_BUILD`-changing merge or release, including introduction of this gate:

1. Block owner-input requests at ingress and let in-flight owner-input requests settle. Stop and
   drain all old workers, and wait for their exit so neither owner nor model input can create
   another reservation. Keep the old reaper, whose runtime matches the existing images, running.
2. Allow that reaper to recover outstanding scopes. Query the production database:
   ```sql
   SELECT count(*) FROM project_computer_operations;
   ```
   Proceed only when the result is `0`. If any row remains, stop the release and investigate
   with the matching reaper still available. Never delete a reservation or force abandonment
   to pass this gate; abandonment can discard source after the last snapshot.
3. Prepare, review and publish the template from the release commit as described above. Only
   after the reservation count is zero may the matching old reaper be stopped or replaced.
4. Merge or release the new commit with owner input still blocked. Deploy required migrations,
   workers, API and reaper in the release order above, then the web. Reopen owner input only
   after the matching services are live. Ordinary stale projects without a held reservation
   can then close and reopen to use the new image.

This is an operator precondition; the automatic release does not enforce the SQL check.

### Deploy the scoped input protocol together

Prevent mixed old/new claim code while enabling scoped input. Block owner input at ingress, stop and drain all old workers, and wait for their exit. Deploy the migration and matching API, reaper, and worker code before reopening owner input. Pending queue requests may wait. Do not clear a reservation to expedite rollout, or delete one by hand: when a machine is gone for good, its owner abandons it from the chat, which also forgets the machine so it is never given input again, and loses anything not in the project's last snapshot. Before a machine's first reservation, input asks its driver which protocol it speaks. A VM created before scoped input could never drain a reservation, so it gets no reservation and no input, and the project otherwise keeps working; close and reopen it to get a machine with the new driver. Existing VMs do not receive a new driver by publishing a template.

The desktop runtime uses Python 3 and libX11/libXtst for fixed full-keyboard and button release and state queries. These are explicit template dependencies. Verify the real installed input binary retains the inherited descriptor with the L2 production-driver probe before claiming the mechanism works. Cooperative fixed input programs, not arbitrary processes, are the containment boundary. Local time budgets do not expire admission reservations.

## Plan mode rollout

Plan mode adds the `turn_requests.plan` column (migration 0017), one event type (`plan.proposed`)
and two optional payload fields (`user.message.plan`, `turn.completed.awaiting`). Every reader parses
events strictly, so an old process or an open old browser tab rejects the new shapes. Old rows still
parse, because both fields are optional.

The danger runs the other way too. An old worker claims a queued request without reading the
`plan` column, so it would run a plan mode request as an ordinary turn with every tool, and an
approval as a build with no plan in its prompt. Once the new API is up, anything can send a plan
intent, so no old worker may still be claiming by then.

For Render, configure the worker migration command before merging, as described in the release
procedure above. CI then enforces migration and worker replacement before API admission. Its
preflight refuses a missing or different migration command before any deploy. For a manual or
non-Render rollout:

1. Apply migration 0017. The column is nullable, so the old API and old workers carry on.
2. Stop and drain every old worker as in the repair ownership rollout above, then deploy the new
   workers. They write the new shapes only when handed a plan intent, and the old API cannot admit
   one, so the old API and reaper never meet those shapes.
3. Deploy the API and the reaper.
4. Deploy the web.

See [ADR-0025](adr/0025-plan-mode-proposes-and-the-next-message-decides.md).

## Steering rollout

Steering adds the `turn_steers` table and `turn_requests.steering_closed` (migration 0019), three event
types (`steer.received`, `steer.applied`, `steer.dropped`) and one route (`POST
/sessions/:id/steers`). Unlike plan mode, **the API writes one of the new events**: it records
`steer.received` the moment it admits a steer, so the new shapes appear in a log as soon as a new
API takes a steer, not only once a new worker runs.

Every reader parses events strictly, so the order is the same as plan mode's, for the same reasons,
plus one. An old worker runs a request without reading or closing its steers. That request settles
normally, so nothing ever answers for the steers joined to it. The pane offers each back as not
sent once the session is idle. So no old worker may be claiming once a new API admits steers.

1. Apply migration 0019. The table is new and the column defaults to false, so the old API and old
   workers carry on.
2. Stop and drain every old worker, then deploy the new workers.
3. Deploy the reaper, then the API. The reaper's janitor reads whole session logs. An old one that
   meets `steer.received` while closing out a request fails that request's announcement and retries
   it on its next tick. On Render the release deploys the API first, so expect that for at most one
   reaper deploy. Retries are idempotent, so the failure costs a delay, not a terminal event.
4. Deploy the web. Only the new web sends a steer. An old tab cannot parse the new events, and
   reloading it fixes that.

Rolling back is not the reverse. Once any `steer.*` event is in a session's log, an API, worker or
reaper from before this change rejects that whole session, as it would any shape it cannot parse, so
a prior image is not a safe rollback once a new API has admitted a steer. Stop the steering producers
and roll forward with compatible readers instead, as with any new event metadata above.

The Render release script already deploys in this order, apart from step 3's swap, and the worker's
pre-deploy command applies 0019 before new workers boot. See
[ADR-0028](adr/0028-a-steer-joins-the-turn-and-the-row-decides-where-it-lands.md).

## App test goal rollout

Migration `0020_turn_request_fixes_test.sql` adds nullable `turn_requests.fixes_test`.
Workers carry that marker into the runtime, which writes optional `user.message.fixesTest` and
`job.started.goal` fields. Old strict event readers reject those fields. Old workers ignore the
queue marker and would judge the next test against the repair prompt again.

For a manual rollout:

1. Apply migration 0020. Its nullable column leaves old requests readable.
2. Stop and drain every old worker, then deploy the new workers.
3. Deploy the reaper and API before accepting requests with `fixesTest`.
4. Deploy the web after every backend reader is compatible. Reload existing browser tabs.
   Old tabs neither send the marker nor understand the new event fields. They can omit repair
   prompts and job cards until reloaded.

The Render release already applies migrations and replaces workers before API admission, then
replaces the reaper before publishing the web. Its API/reaper order differs from step 3. Keep
requests carrying `fixesTest` paused until both deployments finish if clients other than the web
can send them. Publishing the new web does not refresh tabs already open.

Once either new field is durable, do not roll an event reader back to a version that rejects it.
Stop new repair submissions and roll forward with compatible readers. Old logs remain readable,
but already-contaminated test goals are not backfilled or recovered from prompt text. See
[Fix it](computer-use.md#fix-it) for the structured repair path.

## Superseded job outcome rollout

The worker now writes `job.completed` with `outcome: "superseded"` when a message opens a job over
one a dead worker left open (`closingForNewJob`). Any session can produce one on an ordinary turn,
and only the worker writes it. Old rows parse in the new readers, but an old API, reaper or worker
rejects the new row. An old API fails to read that session's log until it is replaced. An old
reaper's janitor fails on it and retries the session on its next tick. There is no database
migration.

So the order is reader first, as in the [usage cache split rollout](#usage-cache-split-rollout),
and with the same steps: hold the automatic release with `[skip ci]` in the merge commit's message,
deploy the commit to `nap-api` and then `nap-reaper` from Render, then to `nap-worker`, and then run
the **CI** workflow on `main` to publish the web at the same SHA. Merge nothing else to `main` until
it has finished.

Browser tabs need no frame stripping. An old tab drops the frame it cannot parse, so it draws the
superseded job as still open in its job history until it is reloaded. The workspace bar describes
the newest job, and that job is unaffected. Once a `superseded` row is durable, do not roll an event
reader back to a version that rejects it.

## Dependency archive rollout

A reopen that has to install now stores an archive at `projects/<projectId>/dependencies.tar.gz`
in the same bucket ([ADR-0032](adr/0032-a-reopen-does-not-reinstall.md)). It holds either the
installed `node_modules`, which later reopens extract instead of installing, or, for a project whose
install runs lifecycle scripts or reads local packages, the packages Bun downloaded, which later
reopens install from with `bun install --offline`. **No new env keys**: it uses `R2_*` as
snapshots do.

- **Mixed versions are safe.** Old workers neither read nor write the archive, so they install
  as before. Anything an old reopen misses only costs that install.
- **Storage is one object per project**, typically tens of MB, capped at 128 MiB by
  `MAX_DEPENDENCY_ARCHIVE_BYTES`. It is replaced in place when a project's dependencies change.
  An install that changed committed files stores none.
- **A reopen holds an archive in worker memory about three times at once** (download, decode,
  upload), so up to about 384 MB at the cap. Several large ones on one worker at once count
  against its memory limit until the archive is streamed.
- **The archive is version 3.** Version-1 and version-2 archives, written by earlier builds of this
  branch if any was ever deployed, read as a miss and are replaced on the next reopen that installs.
- **Deleting a project deletes its archive**, once before its rows and once after, so an upload
  that raced the delete does not survive it. That holds only in code that knows about it. Deleting a
  project from a rolled-back API leaves the archive behind, under a prefix nothing names any
  more. After a rollback, `ListObjectsV2` on `projects/*/dependencies.tar.gz` joined against
  `projects` finds those orphans.
- **Rebuilding the template invalidates every archive at once.** The key includes the image's
  dependency inputs and toolchain, so each project installs once on its next reopen and stores a
  fresh archive.
