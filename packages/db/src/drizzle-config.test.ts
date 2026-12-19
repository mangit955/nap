import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../drizzle.config.ts";

const SRC = fileURLToPath(new URL(".", import.meta.url));

/** The source files that declare a table or an enum, as drizzle.config.ts names them. */
function schemaFiles(): string[] {
  return readdirSync(SRC)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .filter((name) => /\bpg(Table|Enum)\(/.test(readFileSync(`${SRC}${name}`, "utf8")))
    .map((name) => `./src/${name}`)
    .sort();
}

describe("drizzle.config.ts", () => {
  // drizzle-kit reads only the files it is given: a file of tables left out of the list makes the
  // next `db:generate` write a migration that drops them, and its new tables never get one.
  it("lists every source file that declares a table or an enum", () => {
    expect([config.schema].flat().sort()).toEqual(schemaFiles());
  });
});
