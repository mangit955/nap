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
    // The fixture logs a megabyte of filler, which is the whole of spawnSync's default.
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

/**
 * The fixture writing into a pipe nobody reads until it says the pipe is full: a log collector
 * fallen behind at the moment the process dies. The fixture logs a megabyte first, so the pipe
 * fills part way through a line, and only then lets the error escape; the reader waits for that,
 * then a little longer, so the process is already exiting before anything drains. Through pino's
 * default stream (what shipped before) the record is lost, and without its leading newline it is
 * glued to the cut-off line: on Linux under Bun 1.3.13, five runs of five and three of three. A
 * narrower break, the fatal stream alone turned asynchronous, is caught on macOS but only in some
 * Linux runs: a stream opened at the crash has no backlog to queue behind, so its write usually
 * lands anyway. Only `bash` can hold a pipe back like this, so the fixture's stderr goes through
 * a file and its exit status comes back on stderr.
 */
const BACKED_UP_PIPE = `
err=$(mktemp)
"$@" 2>"$err" | {
  n=0
  until grep -q "escaping now" "$err" || [ $n -ge 300 ]; do sleep 0.05; n=$((n + 1)); done
  sleep 0.3
  cat
}
status=\${PIPESTATUS[0]}
cat "$err" >&2
echo "status=$status" >&2
rm -f "$err"
`;

function runIntoBackedUpPipe(mode: "reject" | "throw"): Run {
  return run("bash", ["-c", BACKED_UP_PIPE, "bash", ...fixtureCommand(mode)], "info");
}

/** The record the process died with, and what it said about how it exited. */
function expectRedactedExit(result: Run, message: string): void {
  expect(result.error).toBeUndefined();
  const records = result.stdout.split("\n").filter((line) => line.includes(`"msg":"${message}"`));
  expect(records).toHaveLength(1);
  // A line of its own, not the tail of one the main logger was cut off writing.
  expect(records[0]).toMatch(/^\{"level":60,/);
  // Whole, as a collector that reads one JSON object per line needs it.
  const record: unknown = JSON.parse(records[0] ?? "");
  expect(record).toMatchObject({ level: 60, msg: message });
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

    expect(result.stderr).toContain("escaping now");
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

  it("writes nothing at all when silent", () => {
    const { log, written } = fatalLogToFile("silent");

    log({ err: aQueryError() }, "going down");

    expect(written()).toBe("");
  });

  it("redacts what it writes", () => {
    const { log, written } = fatalLogToFile("info");

    log({ err: aQueryError() }, "going down");

    const out = written();
    expect(out).toContain("Failed query:");
    expect(out).not.toContain(ESCAPED_PARAM);
  });
});
