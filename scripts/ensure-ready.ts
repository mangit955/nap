// Makes the checkout it runs in ready to work in: waits for a worktree setup that is still
// running, then runs `scripts/setup-worktree.ts`, which installs (a second or two when nothing
// changed) and links the env files. One command for an agent to run first, in place of reading
// the `.t3/` markers by hand. Without it, commands run in a fresh worktree before setup finished,
// or after `git checkout` moved to a commit with a different lockfile, failed on a missing
// `node_modules` — the most common failure in the agent threads audited when this was written.
//
// It runs before `bun install`, so it may import Node built-ins and the setup script only.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DONE, FAILED, liveSetupPid, MARKER_DIR } from "./setup-worktree.ts";

/** How a setup that was running here ended, or that none was running. */
export type SetupOutcome = "done" | "failed" | "absent" | "timeout";

/**
 * Waits while a live setup holds `markerDir`, then reports what it left. A `setup-running`
 * marker whose process died counts as absent: that setup will never finish.
 */
export async function waitForSetup(
  markerDir: string,
  { pollMs = 1_000, timeoutMs = 10 * 60_000 }: { pollMs?: number; timeoutMs?: number } = {},
): Promise<SetupOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (liveSetupPid(markerDir) !== null) {
    if (Date.now() >= deadline) return "timeout";
    await sleep(pollMs);
  }
  if (existsSync(join(markerDir, DONE))) return "done";
  if (existsSync(join(markerDir, FAILED))) return "failed";
  return "absent";
}

async function main(): Promise<void> {
  const checkout = resolve(import.meta.dirname, "..");
  const markerDir = join(checkout, MARKER_DIR);
  // T3 starts its own setup without waiting, so it can claim the marker between our look and our
  // run; ours then refuses as "already running". That is a reason to wait again, not a failure.
  for (let attempt = 0; attempt < 3; attempt++) {
    if ((await waitForSetup(markerDir)) === "timeout") {
      process.stderr.write("A worktree setup has run for over 10 minutes; see .t3/ and its PID.\n");
      process.exit(1);
    }
    // Whatever the last setup left, run it once more: it is idempotent, quick when nothing
    // changed, and the only way to catch a lockfile that changed since it ran.
    const setup = spawnSync(process.execPath, [join(checkout, "scripts", "setup-worktree.ts")], {
      cwd: checkout,
      stdio: "inherit",
    });
    if (setup.status === 0 || liveSetupPid(markerDir) === null) process.exit(setup.status ?? 1);
  }
  process.exit(1);
}

if (import.meta.main) await main();
