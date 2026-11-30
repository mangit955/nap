/**
 * What a process does with an error nothing caught: log it, redacted, at `fatal`, and exit 1.
 *
 * With no `unhandledRejection` or `uncaughtException` listener, Bun prints the error itself and
 * exits 1. That print goes around both of the places query parameters are taken out — pino's hook
 * and the patched `console` (`redact-query-params.ts`) — so a `DrizzleQueryError` that escaped
 * would put its values on stdout in its message, its stack and its `params` field.
 *
 * **The exit is kept exactly as it was: code 1, at once, no drain.** A listener replaces the
 * runtime's default, so the process would otherwise keep running in whatever state the error left
 * it. Draining is deliberately not attempted: after an error nobody handled, the turns in flight
 * and the connections they hold are in an unknown state, a drain can wait up to
 * `NAP_DRAIN_TIMEOUT_SECONDS` on them, and a worker that dies without one is already the
 * janitor's to recover (`docs/DEPLOY.md`, "What happens when a pod goes away").
 *
 * The line is written by `createFatalLog`, which finishes the write before `exit` runs and logs at
 * a level `LOG_LEVEL=fatal` still shows (`logger.ts`).
 */

import type { FatalLog } from "./logger.ts";

/** The part of `process` this needs, so a test can hand it something that is not the process. */
export type EscapeTarget = {
  on(event: "unhandledRejection" | "uncaughtException", listener: (error: unknown) => void): void;
  exit(code: number): void;
};

/** The code Bun and Node both exit with for an unhandled rejection or an uncaught exception. */
const ESCAPED_ERROR_EXIT_CODE = 1;

/** Installed once per process by `bootNap`; it changes a global, so a component never calls it. */
export function exitOnEscapedError(log: FatalLog, target: EscapeTarget = process): void {
  const exit = (message: string) => (error: unknown) => {
    try {
      log({ err: error }, message);
    } finally {
      // Even if logging threw: a process left running after an error nobody handled is worse
      // than a missing line.
      target.exit(ESCAPED_ERROR_EXIT_CODE);
    }
  };
  target.on("unhandledRejection", exit("unhandled rejection"));
  target.on("uncaughtException", exit("uncaught exception"));
}
