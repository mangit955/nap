import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { type EscapeTarget, exitOnEscapedError } from "./escaped-errors.ts";
import { createFatalLog, type FatalLog } from "./logger.ts";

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
function fakeEnv(logLevel: string): Record<string, string> {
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
    LOG_LEVEL: logLevel,
  };
}

/**
 * `--no-env-file` and a working directory outside the repo both: Bun loads a `.env` from where it
 * runs, `apps/api/.env` holds real credentials, and one in the temp directory would decide the
 * environment instead of this file.
 */
function fixtureCommand(mode: "reject" | "throw"): string[] {
  return ["bun", "--no-env-file", fixture, mode, ESCAPED_PARAM];
}

type Run = { status: number | null; stdout: string; stderr: string; error: Error | undefined };

function run(command: string, args: string[], logLevel: string): Run {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: fakeEnv(logLevel),
    cwd: tmpdir(),
    timeout: 20_000,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

/**
 * The fixture writing into a pipe that is nearly full, and read only two seconds later: the state
 * of a log collector falling behind. 512 bytes short of 64 KiB, which is a whole Linux pipe buffer
 * and macOS's largest, so the fixture's filler is cut off part way through a line and then stalls,
 * as a busy process's log would. Seen on both macOS and Linux under Bun 1.3.13: without the
 * synchronous write the record is lost, and without its leading newline it is glued to the cut-off
 * line. Only `bash` can hand a child a pipe in that state, so the exit status comes back on
 * stderr, and the padding is taken off before the output is read.
 */
function runIntoBackedUpPipe(mode: "reject" | "throw"): Run {
  const script = `{ head -c 65024 /dev/zero; "$@"; echo "status=$?" >&2; } | { sleep 2; cat; } | tr -d '\\000'`;
  return run("bash", ["-c", script, "bash", ...fixtureCommand(mode)], "info");
}

/** The record the process died with, and what it said about how it exited. */
function expectRedactedExit(result: Run, message: string): void {
  expect(result.error).toBeUndefined();
  const records = result.stdout.split("\n").filter((line) => line.includes(`"msg":"${message}"`));
  expect(records).toHaveLength(1);
  // A line of its own, not the tail of one the main logger was cut off writing.
  expect(records[0]).toMatch(/^\{"level":60,/);
  expect(records[0]).toContain("Failed query:");
  expect(`${result.stdout}${result.stderr}`).not.toContain(ESCAPED_PARAM);
  // A literal, not the module's constant: 1 is what Bun exited with before there was a handler.
  expect(result.stderr).toContain("process.exit called with 1");
}

describe("a query error escaping a booted process, under Bun", () => {
  for (const [mode, message] of [
    ["reject", "unhandled rejection"],
    ["throw", "uncaught exception"],
  ] as const) {
    it(`logs an ${message} without its parameters and exits 1 through the handler`, () => {
      const [command = "bun", ...args] = fixtureCommand(mode);
      const result = run(command, args, "info");

      expectRedactedExit(result, message);
      expect(result.status).toBe(1);
    }, 30_000);
  }

  it("still logs it at LOG_LEVEL=fatal", () => {
    const [command = "bun", ...args] = fixtureCommand("reject");
    const result = run(command, args, "fatal");

    expectRedactedExit(result, "unhandled rejection");
    expect(result.status).toBe(1);
  }, 30_000);

  it("finishes the line before exiting when stdout is backed up", () => {
    const result = runIntoBackedUpPipe("reject");

    expectRedactedExit(result, "unhandled rejection");
    expect(result.stderr).toContain("status=1");
  }, 30_000);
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

/** `createFatalLog` writing to a file instead of stdout, and a way to read what it wrote. */
function fatalLogToFile(level: string): { log: FatalLog; written: () => string } {
  const path = join(mkdtempSync(join(tmpdir(), "nap-fatal-log-")), "out.log");
  const fd = openSync(path, "w");
  return {
    log: createFatalLog({ level }, fd),
    written: () => {
      closeSync(fd);
      return readFileSync(path, "utf8");
    },
  };
}

function aQueryError(): Error {
  return new DrizzleQueryError('select 1 where "token" = $1', [ESCAPED_PARAM]);
}

describe("exitOnEscapedError", () => {
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    it(`on ${event}, logs once, redacted, then exits 1`, () => {
      const { emitter, exits, target } = standIn();
      const { log, written } = fatalLogToFile("info");
      exitOnEscapedError(log, target);

      emitter.emit(event, aQueryError());

      const lines = written().trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Failed query:");
      expect(lines[0]).not.toContain(ESCAPED_PARAM);
      expect(exits).toEqual([1]);
    });
  }

  it("logs a reason that is not an Error", () => {
    const { emitter, target } = standIn();
    const { log, written } = fatalLogToFile("info");
    exitOnEscapedError(log, target);

    emitter.emit("unhandledRejection", "a bare string");

    expect(written()).toContain("a bare string");
  });

  it("still exits when logging throws", () => {
    const { emitter, exits, target } = standIn();
    exitOnEscapedError(() => {
      throw new Error("the log is gone");
    }, target);

    expect(() => emitter.emit("uncaughtException", aQueryError())).toThrow("the log is gone");
    expect(exits).toEqual([1]);
  });
});

describe("createFatalLog", () => {
  it("writes at fatal, so a level that hides errors still shows it", () => {
    const { log, written } = fatalLogToFile("fatal");

    log({ err: aQueryError() }, "going down");

    const record: unknown = JSON.parse(written());
    expect(record).toMatchObject({ level: 60, msg: "going down" });
  });

  it("redacts what it writes", () => {
    const { log, written } = fatalLogToFile("info");

    log({ err: aQueryError() }, "going down");

    const out = written();
    expect(out).toContain("Failed query:");
    expect(out).not.toContain(ESCAPED_PARAM);
  });
});
