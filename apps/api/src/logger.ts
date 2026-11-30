/**
 * The concrete logger: pino, writing JSON to a stream.
 *
 * The context plumbing that makes ids reach code deep in the stack is not here — it is in
 * `@nap/shared/logging`, because the runtime and the agent need it too and the dependency
 * direction gives them one shared home. This module is only the half that picks a library and
 * a destination, which is a decision for whatever boots the process.
 *
 * **No pino transports.** Transports run in worker threads, and this process runs on Bun.
 * Writing plain JSON to a stream keeps the logger dependency-light, keeps output identical
 * under Node and Bun, and is what the tests assert against. Pretty-printing, if it is ever
 * wanted, belongs in a pipe outside the process.
 */

import type { Logger } from "@nap/shared/logging";
import {
  type DestinationStream,
  type LoggerOptions,
  pino,
  destination as pinoDestination,
} from "pino";
import { withoutQueryParams } from "./redact-query-params.ts";

export type CreateLoggerOptions = {
  level: string;
};

/**
 * A pino logger, typed as the narrow interface the rest of the repo is written against.
 *
 * The annotation is the point: it is what fails to compile if pino's shape and ours ever drift
 * apart, and it is checked here — at the one place the two meet — rather than at every call
 * site. No cast, because a cast would assert the compatibility instead of proving it.
 */
export function createLogger(options: CreateLoggerOptions, stream?: DestinationStream): Logger {
  const settings = settingsFor(options);
  return stream === undefined ? pino(settings) : pino(settings, stream);
}

/** The line a process writes as it dies: one record at `fatal`, out before the call returns. */
export type FatalLog = (fields: object, message: string) => void;

/**
 * How long that line may wait on a full stdout. Past it the line is dropped and the process exits
 * anyway: a crashed process left hanging on a log reader is worse than a missing line. It holds
 * only while stdout is non-blocking, which Bun makes it on the first `process.stdout` write; a
 * process that dies before logging anything blocks in `writeSync` instead.
 */
const FATAL_WRITE_BUDGET_MS = 5_000;

/**
 * A logger for the one line a process writes on its way out, redacted like every other.
 *
 * Not `createLogger`'s stream. Under Bun, pino's default destination is `process.stdout`, which
 * queues a write it cannot finish yet, so a process that exits straight after loses the line
 * whenever the pipe to the log collector is backed up. This one writes with `fs.writeSync`,
 * retrying a full pipe until the budget runs out.
 *
 * It starts with a newline: the other stream may have stopped part way through a line, and a
 * collector reading one JSON object per line would otherwise get this record glued to its tail.
 * An empty line is what that costs when nothing was cut off. The newline is why the stream must be
 * `sync`: pino flushes an asynchronous sonic-boom after a `fatal` record, but the newline is a
 * separate write, and left queued it lands after the record instead of before it.
 *
 * At `fatal` rather than `error`, because `LOG_LEVEL=fatal` is a setting operators may use and
 * the reason a process died is the line it must still show. `silent` still means nothing at all.
 *
 * `fd` is for tests; every process writes to stdout, where the rest of its log goes.
 */
export function createFatalLog(options: CreateLoggerOptions, fd = 1): FatalLog {
  return (fields, message) => {
    const deadline = Date.now() + FATAL_WRITE_BUDGET_MS;
    const destination = pinoDestination({
      fd,
      sync: true,
      retryEAGAIN: () => Date.now() < deadline,
    });
    const logger = pino(settingsFor(options), destination);
    // Only `silent` turns `fatal` off, and it means not even the newline.
    if (!logger.isLevelEnabled("fatal")) return;
    destination.write("\n");
    logger.fatal(fields, message);
  };
}

function settingsFor(options: CreateLoggerOptions): LoggerOptions {
  return {
    level: options.level,
    // Every argument of every line, children included, before pino serializes it: a failed
    // query's parameters are user data and must never reach the log. See
    // `redact-query-params.ts`.
    hooks: {
      logMethod(args, method) {
        Reflect.apply(method, this, args.map(withoutQueryParams));
      },
    },
  };
}
