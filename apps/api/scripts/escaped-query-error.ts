/**
 * Boots a real API process and lets a query error escape it, for `escaped-errors.test.ts`.
 *
 * `bootNap` imports `hono/bun` and cannot run under Vitest's Node, and Bun's own handling of an
 * error nobody caught is the thing under test, so the test starts this under Bun with a fake
 * environment. The `api` role on the in-process bus opens no connection until something queries,
 * and nothing here does.
 *
 * `bun scripts/escaped-query-error.ts reject|throw <param>`. The error carries `<param>` as the
 * query's value; the test asserts it is nowhere in the output. `process.exit` is wrapped to print
 * `process.exit called with <code>`, so the test can tell this process's handler from Bun's
 * default, which exits 1 too. Nothing is exported: importing this file would boot a process.
 */

import { DrizzleQueryError } from "drizzle-orm/errors";
import { bootNap } from "../src/boot.ts";

const [mode, param] = process.argv.slice(2);
if ((mode !== "reject" && mode !== "throw") || param === undefined) {
  process.stderr.write("usage: escaped-query-error.ts reject|throw <param>\n");
  process.exit(2);
}

const nap = await bootNap("api");

// What a busy process has in flight when it dies: lines the main logger has queued but not yet
// written. A megabyte is more than any default pipe holds, so with nobody reading, the pipe fills
// part way through a line and the rest waits in the logger — the state the escaped error's own
// line must survive and not be glued to. The pause lets the logger's writes reach that state.
for (let line = 0; line < 1024; line++) nap.logger.info({ filler: "x".repeat(1024) }, "filler");
await new Promise((resolve) => setTimeout(resolve, 300));

// Tells a test holding stdout back that the pipe is as full as it will get. Written to stderr,
// which nothing holds back.
process.stderr.write("escaping now\n");

const exit = process.exit.bind(process);
process.exit = ((code?: number) => {
  process.stderr.write(`process.exit called with ${String(code)}\n`);
  return exit(code);
}) as typeof process.exit;

const error = new DrizzleQueryError(
  'select * from "sessions" where "token" = $1',
  [param],
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { parameters: [param] }),
);

if (mode === "reject") {
  void Promise.reject(error);
} else {
  setTimeout(() => {
    throw error;
  }, 0);
}
