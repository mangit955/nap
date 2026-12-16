/**
 * The start-up and clean-up bookkeeping the local fixture scripts share (`verify-nap.ts`,
 * `computer-local.ts`). Apart from `local-nap.ts` because that one loads `hono/bun`, which only
 * runs under Bun, and this one is tested under Node.
 */
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

/** Fails before anything is started, rather than replacing another service on the port. */
export async function assertPortFree(port: number, hint = ""): Promise<void> {
  await new Promise<void>((ready, fail) => {
    const probe = createServer();
    probe.once("error", () => fail(new Error(`Port ${port} is taken.${hint && ` ${hint}`}`)));
    probe.listen(port, "127.0.0.1", () => probe.close((error) => (error ? fail(error) : ready())));
  });
}

/**
 * The bookkeeping of a script that starts things: each thing it starts is `own`ed as it comes up,
 * and `stop` closes them newest first, records which failed in `<run>/cleanup.json`, and throws if
 * any did. A stop requested while the script is still starting aborts `signal` instead, so the
 * start-up code fails at its next step and its `catch` runs `fail`, which stops what was owned.
 */
export function scriptLifecycle(label: string) {
  const abort = new AbortController();
  const cleanup: { name: string; close: () => Promise<unknown> }[] = [];
  let stopping: Promise<void> | undefined;
  let ending = false;
  let starting = true;
  let runDirectory: string | undefined;

  function stop(): Promise<void> {
    if (stopping) return stopping;
    ending = true;
    abort.abort();
    stopping = (async () => {
      const failures: string[] = [];
      for (const resource of cleanup.reverse()) {
        try {
          await resource.close();
        } catch {
          failures.push(resource.name);
        }
      }
      if (runDirectory)
        await writeFile(
          join(runDirectory, "cleanup.json"),
          JSON.stringify({ ok: failures.length === 0, failures }, null, 2),
        );
      if (failures.length) throw new Error(`${label} cleanup failed: ${failures.join(", ")}`);
    })();
    return stopping;
  }

  return {
    signal: abort.signal,
    get ending() {
      return ending;
    },
    /** Where `stop` writes cleanup.json. */
    keepRecordIn(directory: string) {
      runDirectory = directory;
    },
    async own(name: string, close: () => Promise<unknown>) {
      if (ending) {
        await close();
        throw new Error(`${label} startup was stopped.`);
      }
      cleanup.push({ name, close });
    },
    stop,
    /** Start-up is over: a signal from now on stops what was started and exits. */
    started() {
      starting = false;
    },
    /** Reports a start-up failure, stops what was owned, and returns the exit code: 0 if a signal
     * caused it. */
    async fail(error: unknown): Promise<number> {
      const cancelled = abort.signal.aborted;
      console.error(String(error));
      try {
        await stop();
      } catch (cleanupError) {
        console.error(String(cleanupError));
      }
      return cancelled ? 0 : 1;
    },
    handleSignals() {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        // `on`, not `once`: a second Ctrl-C during cleanup would otherwise fall through to the
        // default handler and kill the process halfway through removing a database container.
        process.on(signal, () => {
          if (ending) return;
          if (starting) {
            ending = true;
            abort.abort();
            return;
          }
          void stop().then(
            () => process.exit(0),
            (error: unknown) => {
              console.error(String(error));
              process.exit(1);
            },
          );
        });
      }
    },
  };
}
