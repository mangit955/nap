/**
 * The database a `db` test file connects to: its worker's own, inside the suite's one container.
 *
 * Every worker gets a copy of the migrated database, made once by the `globalSetup` before any
 * file runs, so `db` files run in parallel with each other and with the rest of the suite instead
 * of one at a time after it. Files in one worker still run one after another and share its copy,
 * so a test must still not assume an empty table. Advisory locks, `LISTEN`/`NOTIFY` and table
 * rows all belong to one database; roles, `pg_stat_activity` and `pg_locks` belong to the whole
 * server, which is why a test that looks a backend or a lock up scopes it to its own
 * `application_name` or to `current_database()`.
 *
 * Only the server's address is provided, on its unmigrated `postgres` database, so a test that
 * skips this fails at its first query rather than sharing a database with other workers.
 * `inject("postgresUrl")`, the name a single shared database went by, no longer compiles.
 */

import { inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    /** The container's server, on a database no test may use. Use `testDatabaseUrl()`. */
    postgresServerUrl: string;
  }
}

/** The database worker `poolId` owns, Vitest numbering its workers from 1. */
export function workerDatabase(poolId: number): string {
  return `nap_worker_${poolId}`;
}

/** The connection string for this worker's own migrated database. */
export function testDatabaseUrl(): string {
  const poolId = Number(process.env.VITEST_POOL_ID);
  if (!Number.isInteger(poolId) || poolId < 1)
    throw new Error(`VITEST_POOL_ID is not a worker number: ${process.env.VITEST_POOL_ID}`);
  const url = new URL(inject("postgresServerUrl"));
  url.pathname = `/${workerDatabase(poolId)}`;
  return url.toString();
}
