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
  let starting = true;
  let runDirectory: string | undefined;

  function stop(): Promise<void> {
    if (stopping) return stopping;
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
    /** A stop was asked for: start-up should give up, and nothing should start anything new. */
    get ending() {
      return abort.signal.aborted;
    },
    /** Where `stop` writes cleanup.json. */
    keepRecordIn(directory: string) {
      runDirectory = directory;
    },
    async own(name: string, close: () => Promise<unknown>) {
      if (abort.signal.aborted) {
        await close();
        throw new Error(`${label} startup was stopped.`);
      }
      cleanup.push({ name, close });
    },
    stop,
    /** Polls `url` until it answers 2xx, giving up when `timeoutMs` passes or a stop is asked for. */
    async waitFor(name: string, url: string, timeoutMs: number): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !abort.signal.aborted) {
        try {
          if ((await fetch(url, { signal: AbortSignal.timeout(3_000) })).ok) return;
        } catch {
          // Not listening yet: Next's first compile and Chrome's start both take a while.
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      throw new Error(`${name} did not answer ${url} within ${timeoutMs / 1000}s.`);
    },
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
          if (abort.signal.aborted) return;
          if (starting) {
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

/** What `stopChild` needs of a child process; `Bun.Subprocess` is one. */
type Child = {
  readonly exitCode: number | null;
  readonly signalCode: unknown;
  readonly exited: Promise<unknown>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
};

/** Asks a child to stop, and kills it if it has not after `graceMs`. */
export async function stopChild(child: Child, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const hard = setTimeout(() => child.kill("SIGKILL"), graceMs);
  try {
    await child.exited;
  } finally {
    clearTimeout(hard);
  }
}
