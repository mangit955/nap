import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "../scripts/check-changed.ts";
import { SPECIFIER } from "./architecture.ts";

/**
 * Only the agent service and the turn's own parts may import `packages/agent/src/turn.ts`.
 *
 * A `Turn`'s state is public so `turn-context.ts` and `turn-tools.ts` can change it in place, on
 * the turn itself. That is safe only while nothing else holds one: a runtime or a test that
 * built a `Turn`, or called a part on one, could change a turn's message list or budget from
 * outside the loop that owns them. The package exports every file (`./*`), so nothing but this
 * check stops `@nap/agent/turn` being imported.
 */

const repoRoot = join(import.meta.dirname, "..");
const TURN = "packages/agent/src/turn.ts";

/** The files that may import it, and why. */
const HOLDERS: Record<string, string> = {
  "packages/agent/src/agent-service.ts": "makes one Turn per runTurn call",
  "packages/agent/src/turn-context.ts": "a part of the turn, given the turn by its loop",
  "packages/agent/src/turn-tools.ts": "a part of the turn, given the turn by its loop",
};

/** Every source file in the workspaces and test/, tracked or not, as absolute paths. */
function sources(): string[] {
  return (
    git(repoRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
      .filter((path) => /^(apps|packages|test)\//.test(path) && /\.(ts|tsx|mts|mjs|js)$/.test(path))
      .map((path) => join(repoRoot, path))
      // Deleted from disk but still in the index until the change is committed.
      .filter((path) => existsSync(path))
  );
}

/** Whether `specifier`, imported from `file`, names turn.ts. */
function namesTurn(file: string, specifier: string): boolean {
  // Any extension or none: TypeScript resolves `./turn`, `./turn.ts` and `./turn.js` alike.
  const bare = specifier.replace(/\.[cm]?[jt]sx?$/, "");
  if (bare === "@nap/agent/turn") return true;
  if (!specifier.startsWith(".")) return false;
  return resolve(dirname(file), bare) === join(repoRoot, TURN.replace(/\.ts$/, ""));
}

function importersOfTurn(files: readonly string[]): string[] {
  return files
    .filter((file) =>
      [...readFileSync(file, "utf8").matchAll(SPECIFIER)].some((match) =>
        namesTurn(file, match[1] ?? ""),
      ),
    )
    .map((file) => file.slice(repoRoot.length + 1))
    .sort();
}

describe("turn.ts", () => {
  it("is imported only by the agent service and the turn's own parts", () => {
    expect(importersOfTurn(sources())).toEqual(Object.keys(HOLDERS).sort());
  });
});
