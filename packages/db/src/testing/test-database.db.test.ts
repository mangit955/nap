import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl, workerDatabase } from "./test-database.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("testDatabaseUrl", () => {
  it("reaches this worker's own database, already migrated", async () => {
    const sql = postgres(testDatabaseUrl(), { max: 1 });
    try {
      const [row] = await sql<{ name: string; queue: string | null }[]>`
        select current_database() as name, to_regclass('turn_requests')::text as queue`;
      expect(row).toEqual({
        name: workerDatabase(Number(process.env.VITEST_POOL_ID)),
        queue: "turn_requests",
      });
    } finally {
      await sql.end();
    }
  });

  it.each([undefined, "", "0", "1.5", "one"])(
    "refuses VITEST_POOL_ID=%s rather than guess a database",
    (id) => {
      vi.stubEnv("VITEST_POOL_ID", id);
      expect(() => testDatabaseUrl()).toThrow(/VITEST_POOL_ID is not a worker number/);
    },
  );

  it("names a different database for each worker", () => {
    expect(new Set([1, 2, 3].map(workerDatabase)).size).toBe(3);
  });
});
