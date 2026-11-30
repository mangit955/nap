import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import {
  ESCAPED_ERROR_EXIT_CODE,
  type EscapeTarget,
  exitOnEscapedError,
} from "./escaped-errors.ts";
import { createLogger } from "./logger.ts";

/**
 * An error nobody caught, in a real process and in a stand-in for one.
 *
 * The process half is what matters: the default being replaced is Bun's, and production runs Bun,
 * so it is run under Bun rather than trusted from Node. The stand-in half pins the handler's own
 * contract without touching this worker's `process`, whose listeners Vitest and other tests own.
 */

/** Recognisable anywhere it turns up, and in no other output. */
const ESCAPED_PARAM = "escaped-param-7f3a9c";

const fixture = fileURLToPath(new URL("../scripts/escaped-query-error.ts", import.meta.url));

/** Enough for `parseEnv`, pointing at nothing: the fixture opens no connection. */
function fakeEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    DATABASE_URL: "postgres://nap:nap@127.0.0.1:1/nap",
    E2B_API_KEY: "fake",
    OPENROUTER_API_KEY: "fake",
    BETTER_AUTH_SECRET: "fake-secret-for-tests",
    NAP_KEY_ENCRYPTION_SECRET: randomBytes(32).toString("base64"),
    R2_ACCOUNT_ID: "fake",
    R2_BUCKET: "fake",
    R2_ACCESS_KEY_ID: "fake",
    R2_SECRET_ACCESS_KEY: "fake",
    NODE_ENV: "test",
    LOG_LEVEL: "info",
  };
}

function runFixture(mode: "reject" | "throw") {
  const run = spawnSync("bun", [fixture, mode, ESCAPED_PARAM], {
    encoding: "utf8",
    env: fakeEnv(),
    // Not the repo: Bun loads a `.env` from its working directory, and `apps/api/.env` holds
    // real credentials.
    cwd: tmpdir(),
    timeout: 20_000,
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}`, error: run.error };
}

describe("a query error escaping a booted process, under Bun", () => {
  for (const [mode, message] of [
    ["reject", "unhandled rejection"],
    ["throw", "uncaught exception"],
  ] as const) {
    it(`logs an ${message} without its parameters and exits 1 through the handler`, () => {
      const run = runFixture(mode);

      expect(run.error).toBeUndefined();
      expect(run.output).toContain(`"msg":"${message}"`);
      expect(run.output).toContain("Failed query:");
      expect(run.output).not.toContain(ESCAPED_PARAM);
      expect(run.output).toContain(`process.exit called with ${ESCAPED_ERROR_EXIT_CODE}`);
      expect(run.status).toBe(ESCAPED_ERROR_EXIT_CODE);
    }, 30_000);
  }
});

/** A process that records what it was asked to do instead of doing it. */
function standIn() {
  const emitter = new EventEmitter();
  const exits: number[] = [];
  const target: EscapeTarget = {
    on: (event, listener) => {
      emitter.on(event, listener);
    },
    exit: (code) => {
      exits.push(code);
    },
  };
  return { emitter, exits, target };
}

function recordingLogger() {
  const lines: string[] = [];
  return {
    lines,
    logger: createLogger({ level: "info" }, { write: (l: string) => lines.push(l) }),
  };
}

function aQueryError(): Error {
  return new DrizzleQueryError('select 1 where "token" = $1', [ESCAPED_PARAM]);
}

describe("exitOnEscapedError", () => {
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    it(`on ${event}, logs through the logger, redacted, then exits 1`, () => {
      const { emitter, exits, target } = standIn();
      const { lines, logger } = recordingLogger();
      exitOnEscapedError(logger, target);

      emitter.emit(event, aQueryError());

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Failed query:");
      expect(lines[0]).not.toContain(ESCAPED_PARAM);
      expect(exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
    });
  }

  it("still exits when logging throws", () => {
    const { emitter, exits, target } = standIn();
    const { logger } = recordingLogger();
    const throwing = {
      ...logger,
      error: () => {
        throw new Error("the log is gone");
      },
    };
    exitOnEscapedError(throwing, target);

    expect(() => emitter.emit("uncaughtException", aQueryError())).toThrow("the log is gone");
    expect(exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });
});
