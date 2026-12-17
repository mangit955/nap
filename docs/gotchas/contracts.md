# Gotchas: Types and data contracts

Read before touching types, schemas, the event contract, env parsing.

- **`Omit` over a discriminated union collapses it.** `Omit<NapEvent, "seq">` lets `tool.call` accept a `turn.failed` payload. Use `DistributiveOmit` from `packages/shared/src/ports/event-store.ts`.

- **A `command.output` row is not one write by the process.** `run_command` coalesces output (about 4KB or 100ms, one buffer handed over whenever stdout and stderr alternate), so only the concatenation of a call's rows means anything. A test scripting three chunks on one stream sees one event; alternate the streams to see three.

- **`apps/api` env is validated by a pure `parseEnv(record)` at boot**, never by reading `process.env` at import time, so env tests mutate no global state.

- **A field added to an event payload must `.default()` to a fact about old rows.** Rows are parsed against `NapEventSchema` on the way out, so a new required key makes every older session unreadable. `turn.started`'s `source` is the example.

- **An event read back from Postgres is never string-identical to the one written.** `created_at` is `timestamptz`, so it comes back as a `Date` and an ISO string gains `.000`. The store maps it with `.toISOString()`; normalize through `new Date(…).toISOString()` before `isSameEvent`, or a retried append always writes twice.

- **Content alone cannot identify an event.** A turn can emit two identical `command.output` chunks in one millisecond, so a retried append matches only rows above `AppendOptions.retryAfterSeq`.

- **An append is one statement: increment `sessions.head_seq` and insert, in one CTE.** Don't replace it with an advisory lock plus `max(seq)+1`: the snapshot predates the lock, so concurrent writers collide. `greatest(head_seq, max(seq)) + 1` keeps `max(seq)` as a floor for rows written without advancing the counter. A missing session fails as `23503`, which must not be retried. See `docs/adr/0026`.

- **A `Proxy` cannot reach a class's `#private` fields.** Methods touching them throw `TypeError: Receiver must be an instance of class`; delegate the methods by hand.
