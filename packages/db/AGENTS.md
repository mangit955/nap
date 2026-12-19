# packages/db

Rules for every edit here. The queue and lease rules live with the API: `bun run gotchas api lease`
and `bun run gotchas api announce`; the event contract with `bun run gotchas contracts`.

- **A migration is generated from the schema files `drizzle.config.ts` lists** with
  `bun run --cwd packages/db db:generate`; commit the SQL with its `drizzle/meta/` snapshot.
- **An append is one statement:** `sessions.head_seq` is incremented and the event inserted in one
  CTE (ADR-0026).
- **A field added to an event payload `.default()`s to a fact about old rows**, and an event read
  back is never string-identical to the one written.
- **The lease is the partial unique index `unique (session_id) where state = 'leased'`.**
- **`*.db.test.ts` connects through `testDatabaseUrl()`** to its worker's migrated database: never
  assume an empty table, and assert on SQLSTATE codes, not driver messages (`docs/testing.md`).
