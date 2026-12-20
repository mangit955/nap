/**
 * `bun run dev`'s Postgres (`infra/docker-compose.yml`) runs the image the `db` suite tests
 * against, so development and CI agree about what Postgres does. The two were kept equal by a
 * comment, which by the time anyone checked named a file that no longer held the pin.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { POSTGRES_IMAGE } from "../packages/db/src/testing/postgres-container.ts";

it("runs the image the db suite pins", () => {
  const compose = readFileSync(join(import.meta.dirname, "..", "infra/docker-compose.yml"), "utf8");
  expect(parse(compose).services.postgres.image).toBe(POSTGRES_IMAGE);
});
