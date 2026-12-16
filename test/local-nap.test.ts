import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The local fixture scripts compose Nap through `apps/api/scripts/local-nap.ts`, and it builds what
 * production's `apps/api/src/boot.ts` builds: every Postgres class boot constructs, handed the
 * session-list announcer wherever boot hands it one. The copies it replaced drifted: one shipped
 * without the title store, and "Regenerate title" failed only in the fixture.
 *
 * Crude on purpose, as `session-list-writers.test.ts` is: it reads the two files' text.
 */

const repoRoot = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

/** Built by boot for a deployment that a single local process does not have, each with why. */
const PRODUCTION_ONLY: Record<string, string> = {
  PostgresNotifyTransport: "the LISTEN connection; a local process announces within itself",
  PostgresNotifyEventBus: "fans events out across processes over that connection",
  PostgresClaimChannel: "wakes workers in other processes; a local worker polls",
  PostgresCancelChannel: "reaches a turn on another worker",
  PostgresAdvisoryLock: "keeps two reapers apart during a rolling update",
  PostgresCapacityReconciler: "reconciles capacity against E2B's own list of sandboxes",
};

/** The argument text of each `new Name(` in `source`, matched to its closing parenthesis. */
function constructions(source: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const match of source.matchAll(/\bnew (Postgres\w+)\(/g)) {
    const start = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let end = start;
    while (end < source.length && depth > 0) {
      if (source[end] === "(") depth += 1;
      else if (source[end] === ")") depth -= 1;
      end += 1;
    }
    const name = String(match[1]);
    found.set(name, [...(found.get(name) ?? []), source.slice(start, end - 1)]);
  }
  return found;
}

/** What `local` misses of `boot`: a class it never builds, or builds without the announcer. */
function drift(boot: string, local: string): string[] {
  const built = constructions(local);
  return [...constructions(boot)].flatMap(([name, calls]) => {
    if (PRODUCTION_ONLY[name] !== undefined) return [];
    const localCalls = built.get(name);
    if (localCalls === undefined) return [`${name} is not built`];
    const announces = (args: string) => /\bsessionList\b(?!\s*:\s*null)/.test(args);
    return calls.some(announces) && !localCalls.every(announces)
      ? [`${name} is built without sessionList`]
      : [];
  });
}

describe("the local composition builds what boot builds", () => {
  it("holds for the real files", () => {
    expect(drift(read("apps/api/src/boot.ts"), read("apps/api/scripts/local-nap.ts"))).toEqual([]);
  });

  it("lists no production-only class boot no longer builds", () => {
    const boot = constructions(read("apps/api/src/boot.ts"));
    expect(Object.keys(PRODUCTION_ONLY).filter((name) => !boot.has(name))).toEqual([]);
  });

  it("catches a missing store and a missing announcer", () => {
    const boot = `
      titles: new PostgresProjectTitleStore(db, { sessionList }),
      queue: new PostgresTurnQueue(db, { claims, sessionList }),
      lock: new PostgresAdvisoryLock(connection),
    `;
    const local = `
      queue: new PostgresTurnQueue(db, { claims: null, sessionList: null }),
    `;
    expect(drift(boot, local)).toEqual([
      "PostgresProjectTitleStore is not built",
      "PostgresTurnQueue is built without sessionList",
    ]);
  });
});
