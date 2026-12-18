# Gotchas: API, auth and logging

Read before touching `apps/api`: routes, auth, limits, logging, `/health`, the turn queue and
leases, the three entrypoints.

- **Forward the request's signal into desktop startup, and skip credential acquisition once it is cancelled.** Strict Mode and navigation abort stream fetches while the server-side start holds the action lock, and the abandoned start can outlast the replacement's wait.

- **Never guess which request owns a legacy repair from its text, timing or position.** The activity endpoint reads an event prefix before queue state and retires only that prefix; a stale response must not settle a newer request. See ADR-0017.

- **Identify a queued cancellation by its admitted request ID and its queue status**, never by prompt text or another turn's failure: it may have no transcript event.

- **A worker on the in-process event bus streams to nobody, with clean logs everywhere.** Every socket is on an API pod, so a split deployment needs `NAP_EVENT_BUS=postgres`. `bootNap` refuses to start a worker without it; keep that refusal.

- **A concurrency bound counts and starts in the same synchronous tick.** A permit handed to a waiter across an `await` leaves a one-microtask window for a fresh caller to take it too. `ThumbnailLane`'s `#pump` is the pattern.

- **Anything reading a sandbox's git state beside a running turn uses `workspaceState`** (`git --no-optional-locks status`). A plain `git status` takes `index.lock` and fails the turn's `git add`.

- **Only the photograph runs after the lease is returned; the snapshot, verification and a publish stay under it.** A restore reads the newest snapshot row and the idle sweep checks only `anyLeased`. Overlapping the snapshot with the next round would need a durable pending-snapshot record (ADR-0022 D4).

- **The per-session lease is the partial unique index `unique (session_id) where state = 'leased'`, and writes against it have three rules.** (1) The claim selects the candidate first, capturing its id outside the transaction callback, then updates; the index aborts the transaction without saying which row. (2) A cancel matches `state in ('queued','leased')` in one statement, and fails a queued row outright. (3) A renewal that updates zero rows is fatal; one that could not reach the database is not. The margins are in `@nap/shared/lease-windows`.

- **The janitor marks an orphan announced (`finished_at`) only after its terminal events are durable.** It takes the row first, appends, then marks. The reverse order can leave a chat spinning forever; this one can at worst duplicate a `turn.failed`.

- **"Is this session busy?" is `TurnQueue.anyLeased`, and an expired lease still reads busy.** Only the janitor frees a row, past the grace, so fakes must not treat expiry as free. `TurnRegistry` is a single-process fast path only.

- **Opening a project queues a `resume` request under the lease, never a detached call.** So the project routes require the model settings (a queued row carries a concrete model), and an open can be refused for a model. An orphaned `resume` that started no repair gets only a notice. Repeated opens before a worker claims one each queue a row; they fold to `none`.

- **One `EventStore` and one `EventBus` per process.** A second pair compiles and streams nothing. `composeNap` takes them as arguments for this reason.

- **The notify bus sends `{sessionId, seq}`, never the event; the log is the delivery.** `NOTIFY` caps payloads at 8000 bytes. `LISTEN` needs its own connection, never a transaction pooler (`NAP_LISTEN_DATABASE_URL`). postgres.js re-issues `LISTEN` silently, so liveness comes from the echo channel `/readyz` reads. A subscription's cursor starts at the head, and a notification arriving first wins; cursors never move back. Catch-up is one `readTails` query for all sessions, and notification reads are coalesced.

- **All three processes come from one composition (`compose.ts`), and `role` only gates loops.** Its types are in `compose-deps.ts`, and `createApp`'s argument in `compose-app.ts`. `index.ts` only reads the environment, builds real clients and handles signals, so tests and fixtures build the same system with fakes. The reaper must be exactly one process (`replicas: 1` plus a `pg_try_advisory_lock`), and its sweep is asked to `holdProcessOpen` or the process exits. The janitor runs beside it on its own ticker, not under the lock.

- **A cancel wake-up names a request and only triggers a renewal.** Send it after `requestCancel` returns. `NapDeps.cancels` is required and nullable, because a missing one compiles into a fifteen-second stop button. See ADR-0023.

- **Every writer of a `turn_requests` row announces a claim after its commit, never inside the transaction.** Writers that free a session (settle, the janitor's reclaim) announce too. A store running inside a caller's transaction must not announce: its savepoint is not the commit. Unannounced requests are claimed seconds late with every test green. `test/claim-writers.test.ts` catches a new file that never calls `.announce()`, not one that calls it inside the transaction. See ADR-0027.

- **Every writer of something a session card draws announces its owner after the commit**, and only when a drawn field changed. `test/session-list-writers.test.ts` catches a missing announcer; the hub listens only on the first `/ws/account` subscriber.

- **`TurnWorker.run` must never reject, and must release its `TurnRegistry` entry in `finally`.** It runs detached, so a rejection kills the Bun process with every turn on it.

- **Escaped errors go through `exitOnEscapedError`, redacted, then `process.exit(1)` with no drain.** Bun's own print bypasses redaction and leaked query values. The line uses `createFatalLog` with `fs.writeSync` so it survives the exit.

- **`hono/bun`'s `upgradeWebSocket` needs a live `Bun.serve`**, so socket logic lives in `apps/api/src/ws/event-stream.ts` behind a two-method type. A successful upgrade returns 200.

- **Better Auth maps `session` to `authSessions` by explicit `modelName`, with an explicit four-key `schema`.** `usePlural: true` maps it to `sessions`, the chat table. Ids need `advanced.database.generateId: "uuid"`. Field names are drizzle properties, not columns.

- **`resolveTurnAccess` decides the model, the effort and who pays, together, and returns a concrete version, never a line.** Every route that queues sandbox work calls it before writing. Unset `NAP_FREE_MODEL` means no free tier (`byok_required`); setting it is a spending decision. The free tier has its own `TurnRateLimiter` instance. `/models` and the refusal follow the same rules, and a test keeps them agreeing.

- **`model_unavailable` from `resolveTurnAccess` is a 409 refusal sent before anything is written: a line with no usable version. It is not the `turn.failed` reason of the same name** (`model.md`). The dashboard's composer gives the draft back on the 409.

- **A credential never reaches an event payload or a log line**, and a direct Anthropic key needs the `anthropic/` prefix removed (`toDirectAnthropicModel`). Clients are cached by `platform + apiKey`; `createClient` is injectable so tests make no live calls.

- **Saved keys are sealed with AES-256-GCM (`secret-box.ts`) and never returned.** `GET /account/api-key` answers `{configured, platform, hint}`, asserted with `toEqual`. A key check that fails on the network is not a bad key.

- **better-auth's `anonymous` plugin needs `users.is_anonymous`.** Parse `isAnonymous` with Zod rather than casting its `any`; a failed parse reads as `false`.

- **`unique(provider_id, account_id)` on `accounts` is a backstop no ordinary path reaches.** Keep it: it catches two simultaneous callbacks. `accounts.db.test.ts` asserts it directly.

- **The auth client returns `{ error }` for a refused sign-in and rejects when it cannot send.** Handle both, with different messages: a network failure is not a bad password.

- **CORS names the web origin with credentials; never reflect `*`.** Hand-written browser calls go through `apps/web/src/api/credentialed-fetch.ts`.

- **Authorization is deny-by-default in `app.ts`, and another user's resource is 404, never 403.** Public paths are listed in `require-user.ts`; a missing `authenticate` refuses everyone. Ownership is filtered in the query, and in-memory fakes filter too. `route-coverage.test.ts` fails on an unclassified route.

- **Spending limits are applied route by route, and a route that queues work must join a list.** Both limits: `POST /sessions/:id/turns`, `…/steers`, `…/tests` (through `refuse`), `POST /sessions/start`, and GitHub feedback approval. Quota only: `POST /projects/:projectId/open`. Neither: `POST /github/import` and GitHub publish. Rate limits are 429 with `Retry-After`; the sandbox quota is 409 `sandbox_quota_exceeded`. Only `refuse` puts `code: "rate_limited"` on its 429, so the browser tells the others apart by status. A refused attempt consumes nothing, the window slides, and a project that already has a sandbox skips the quota.

- **The rate limiter is a Postgres table on the database's clock.** Count and insert run in one transaction under a per-user, per-tier `pg_advisory_xact_lock`. `tier` keeps free and paid apart. The quota is checked before the rate limit, because the rate check records.

- **A route's sandbox check is advisory; `SandboxCapacity` reserves at creation, and a reservation has two ends.** `acquireSandbox` reserves, activates, and releases on failure; `putProjectAway` releases on destroy. A returned `reservation_reclaimed` costs the turn; an `activate` that throws does not.

- **Anything signed, persisted or sent to a strict schema lists its fields, never spreads a record.** Adding `projectName` to `SessionRecord` turned every computer-control grant into `409 stale_grant`.

- **Hono resolves no route parameters inside `app.use("*", …)`.** Log ids come from `apps/api/src/log-ids.ts`, which reads the raw path.

- **The log-context seam is `@nap/shared/logging`; pino stays in `apps/api/src/logger.ts`.** `withLogContext` opens a scope; `addLogContext` enriches the open one, as authentication must.

- **A failed query's error carries the query's values, and every logger prints them unless told not to.** `createLogger` strips them in a `logMethod` hook, Better Auth logs through `auth/better-auth-log.ts`, and `bootNap` calls `redactConsole()`. A process that skips `bootNap` or builds its own pino gets none of it. `auth/auth-log.test.ts` and `auth/auth-log.db.test.ts` fail if a token or user id leaks.

- **`/health` answers 200 even when degraded; `/readyz` is the status-code probe and `/livez` touches nothing.** `/readyz` checks the database and the LISTEN connection, never E2B, which every replica shares. Probe deadlines are sized by the slowest healthy case: Neon's cold start takes about 1.8s, so `/health` waits 5s.

- **`bun run acceptance` spends real money**, needs `bun run dev`, and is in no allow-list or vitest glob on purpose. A socket opened at `seq=0` replays the previous turn's `turn.completed`, and closing a project kills its preview URL: poll a URL for 200 before handing it to a person.

- **Servers set `idleTimeout` from `http-options.ts` (120s).** Bun's 10s default drops a slow handler's connection while it still logs 200, which the browser reports as "Could not reach the server". The worker and reaper serve no HTTP.

- **Steer admission locks the running request `for no key update`, not `for share`.** `for share` still fences the close but lets two admissions read the backlog together. Staged tests in `postgres-turn-queue.db.test.ts` cover both halves; see ADR-0028.

- **Sidebar search reads only `user.message` and `steer.received`, never the agent's words.** Repair prompts (`payload ? 'repair'`) are excluded too. `agent.message` is stored in ~120-character pieces, so a phrase across two rows never matches. The partial trigram index `events_message_text_trgm` is over exactly that type list, and the query must repeat it word for word or the planner skips the index (#453 tracks a test for it).

- **A settle written in SQL formats `doneAt` like `toISOString()`**, with `to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`. `to_jsonb(now())` writes a form `NavigationSchema` refuses.
