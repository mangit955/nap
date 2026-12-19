/**
 * One Postgres container for the whole `db` suite, holding one migrated database per worker.
 *
 * Starting a container per test file would dominate the runtime, so the container and the
 * migrations are set up once here. The migrated database is then copied once per Vitest worker
 * (`CREATE DATABASE … TEMPLATE`, a file copy, far cheaper than migrating again), and each file
 * connects to its worker's copy through `testDatabaseUrl()`; see `test-database.ts` for what that
 * isolates and what it does not. Files sharing a worker share its copy, so tests must still not
 * assume an empty table — they insert their own rows and assert on those.
 *
 * The connection string reaches the tests through Vitest's `provide`/`inject` rather than an
 * environment variable, so a test that forgets to set it up fails to compile rather than
 * silently talking to a developer's local database.
 *
 * Starting the container is `startMigratedPostgres`'s job rather than this file's: a suite in
 * another Vitest project needs the same database and has no way to reach a `globalSetup` bound
 * to this one.
 */

import { availableParallelism } from "node:os";
import postgres from "postgres";
import type { TestProject } from "vitest/node";
import { type MigratedPostgres, startMigratedPostgres } from "./postgres-container.ts";
import { workerDatabase } from "./test-database.ts";

let database: MigratedPostgres | undefined;

/**
 * How many workers can run at once: Vitest numbers them 1 to this. Resolved as Vitest resolves it
 * (the project's setting, then the run's, then one per core), and never below the core count, so
 * a worker number this misses would take an explicit `--maxWorkers` above it, and then fails to
 * connect rather than sharing a database.
 */
function workerCount(project: TestProject): number {
  return Math.max(
    project.config.maxWorkers || 0,
    project.vitest.config.maxWorkers || 0,
    availableParallelism(),
  );
}

export async function setup(project: TestProject): Promise<void> {
  database = await startMigratedPostgres();
  const migrated = new URL(database.url);
  const template = migrated.pathname.slice(1);

  // Connected to the server's own `postgres` database: a template must have no other session.
  const server = new URL(database.url);
  server.pathname = "/postgres";
  const admin = postgres(server.toString(), { max: 1 });
  try {
    for (let poolId = 1; poolId <= workerCount(project); poolId++) {
      await admin.unsafe(`create database ${workerDatabase(poolId)} template ${template}`);
    }
  } finally {
    await admin.end();
  }

  project.provide("postgresServerUrl", server.toString());
}

export async function teardown(): Promise<void> {
  await database?.stop();
}
