/**
 * A sandbox that only pretends to exist, for the local fixture scripts that run a real turn
 * through the real composition without spending anything. One copy, so the fixtures cannot drift
 * apart in what a turn's git commands answer. Nothing here reaches E2B.
 */

import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { COMMIT_COMMAND, committed } from "@nap/sandbox/testing/script-git";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";

/** What the project template declares, so the verifier finds checks to run. */
const TEMPLATE_MANIFEST = { scripts: { build: "vite build", dev: "vite --host" } };

/** The commit every fake turn's `git rev-parse HEAD` answers, and every fake commit lands on. */
export const FAKE_HEAD = "0".repeat(40);

/**
 * An in-memory sandbox answering the commands a turn actually runs, git included.
 *
 * @param previewUrl Where a serving port answers; unset, an address that never resolves.
 */
export function fakeSandbox(
  previewUrl?: (sandboxId: string, port: number) => string,
): InMemorySandboxManager {
  return new InMemorySandboxManager({
    ...(previewUrl === undefined ? {} : { previewUrl }),
    defaultExec: () => ({ exitCode: 0, stdout: "" }),
    serves: [TEMPLATE_DEV_PORT],
    seed: { [`${PROJECT_ROOT_PATH}/package.json`]: JSON.stringify(TEMPLATE_MANIFEST) },
  })
    .script(COMMIT_COMMAND, committed(FAKE_HEAD))
    .script(/git rev-parse HEAD/, { exitCode: 0, stdout: `${FAKE_HEAD}\n` });
}
