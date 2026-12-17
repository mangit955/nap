# apps/api

Rules for every edit here. Before touching routes, auth, limits, logging, the queue or leases, list
the rest with `bun run gotchas api` and read the ones that touch your change.

- **Three processes, one composition.** `src/index.ts` serves and executes nothing, `src/worker.ts`
  executes turns and serves nothing, `src/reaper.ts` sweeps and runs as exactly one replica. All
  three go through `bootNap` in `src/boot.ts`; a new dependency is wired there once
  (`docs/architecture.md`).
- **Authorization is deny-by-default in `app.ts`**; another user's resource answers 404, never 403.
- **A route that queues work is classified for both spending limits, quota only, or neither**;
  limits are applied route by route (`bun run gotchas api spending`).
- **A credential never reaches an event payload or a log line**, and anything signed, persisted or
  sent to a strict schema lists its fields rather than spreading a record.
- **Writers of `turn_requests` rows, or of anything a session card draws, announce after the
  commit**, never inside the transaction.
- **Env is validated by a pure `parseEnv(record)` at boot** (`bun run gotchas contracts env`).
- **`bun run acceptance` spends real money**: ask first (`docs/commands.md`).
