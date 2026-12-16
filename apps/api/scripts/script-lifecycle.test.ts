import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertPortFree, scriptLifecycle } from "./script-lifecycle.ts";

describe("scriptLifecycle", () => {
  it("closes what it owns newest first, and records the ones that failed", async () => {
    const life = scriptLifecycle("fixture");
    const directory = await mkdtemp(join(tmpdir(), "local-nap-"));
    life.keepRecordIn(directory);
    const closed: string[] = [];
    await life.own("database", async () => closed.push("database"));
    await life.own("server", async () => {
      closed.push("server");
      throw new Error("would not stop");
    });
    await life.own("browser", async () => closed.push("browser"));

    await expect(life.stop()).rejects.toThrow("fixture cleanup failed: server");
    expect(closed).toEqual(["browser", "server", "database"]);
    expect(life.signal.aborted).toBe(true);
    expect(JSON.parse(await readFile(join(directory, "cleanup.json"), "utf8"))).toEqual({
      ok: false,
      failures: ["server"],
    });
  });

  it("stops once however often it is asked", async () => {
    const life = scriptLifecycle("fixture");
    const close = vi.fn(async () => {});
    await life.own("server", close);
    await Promise.all([life.stop(), life.stop()]);
    await life.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes at once what is owned after a stop, and fails the start-up", async () => {
    const life = scriptLifecycle("fixture");
    await life.stop();
    const close = vi.fn(async () => {});
    await expect(life.own("late", close)).rejects.toThrow("fixture startup was stopped.");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("exits 1 on a failed start-up and 0 on one a stop cut short, closing what it owned", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = scriptLifecycle("fixture");
    const close = vi.fn(async () => {});
    await failed.own("server", close);
    expect(await failed.fail(new Error("no port"))).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);

    const stopped = scriptLifecycle("fixture");
    void stopped.stop();
    expect(await stopped.fail(new Error("aborted"))).toBe(0);
    quiet.mockRestore();
  });
});

describe("assertPortFree", () => {
  it("passes a free port and names a taken one", async () => {
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    await expect(assertPortFree(address.port, "Pass --port.")).rejects.toThrow(
      `Port ${address.port} is taken. Pass --port.`,
    );
    await new Promise<void>((done) => server.close(() => done()));
    await expect(assertPortFree(address.port)).resolves.toBeUndefined();
  });
});
