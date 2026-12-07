import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waitForSetup } from "../scripts/ensure-ready.ts";
import { DONE, FAILED, RUNNING } from "../scripts/setup-worktree.ts";

const scratch: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

function markerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nap-ready-"));
  scratch.push(dir);
  return dir;
}

/** A live process that is not this one, to stand in for a setup still installing. */
function liveSetup(dir: string): ChildProcess {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(child);
  writeFileSync(join(dir, RUNNING), `${child.pid}\n`);
  return child;
}

const fast = { pollMs: 10, timeoutMs: 2_000 };

describe("waitForSetup", () => {
  it("returns at once when setup already finished or failed", async () => {
    const done = markerDir();
    writeFileSync(join(done, DONE), "");
    expect(await waitForSetup(done, fast)).toBe("done");

    const failed = markerDir();
    writeFileSync(join(failed, FAILED), "boom");
    expect(await waitForSetup(failed, fast)).toBe("failed");
  });

  it("reads no marker, and a running marker whose process died, as never set up", async () => {
    expect(await waitForSetup(markerDir(), fast)).toBe("absent");

    const dead = markerDir();
    const child = liveSetup(dead);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(await waitForSetup(dead, fast)).toBe("absent");
  });

  it("waits while a live setup runs, and reports how it ended", async () => {
    const dir = markerDir();
    liveSetup(dir);
    const waited = waitForSetup(dir, fast);
    setTimeout(() => {
      writeFileSync(join(dir, DONE), "");
      rmSync(join(dir, RUNNING));
    }, 100);
    expect(await waited).toBe("done");
  });

  it("gives up after the timeout instead of waiting for ever", async () => {
    const dir = markerDir();
    liveSetup(dir);
    expect(await waitForSetup(dir, { pollMs: 10, timeoutMs: 100 })).toBe("timeout");
  });
});
