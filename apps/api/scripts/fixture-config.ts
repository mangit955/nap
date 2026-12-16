/**
 * The configuration the local fixture scripts compose Nap with: real API, fake infrastructure,
 * nothing that spends money.
 *
 * Ceilings are wide enough that a fixture never trips one by accident. Production's numbers are
 * deliberately not used: a fixture that ran at `NAP_MAX_SANDBOXES_TOTAL=10` would report quota
 * refusals instead of the screen it exists to show. A script overrides only what it is about.
 */

import type { NapConfig } from "../src/compose.ts";

export function fixtureConfig(users: number): NapConfig {
  return {
    NAP_WEB_ORIGIN: "http://localhost:3000",
    NAP_FREE_MODEL: "fixture/fake",
    NAP_MAX_STEPS: 8,
    NAP_CONTEXT_BUDGET_TOKENS: 80_000,
    NAP_MAX_SANDBOXES_PER_USER: 2,
    NAP_FREE_MAX_SANDBOXES_PER_USER: 2,
    NAP_MAX_SANDBOXES_TOTAL: users * 2,
    NAP_SANDBOX_TTL_MINUTES: 30,
    // Far longer than any fixture session, so the reaper never takes a sandbox away mid-demo.
    NAP_REAP_IDLE_MINUTES: 29,
    NAP_VIEWER_KEEP_WARM_MINUTES: 60,
    NAP_REAP_INTERVAL_SECONDS: 600,
    // Nothing here kills a worker, so the janitor has nothing to find.
    NAP_JANITOR_INTERVAL_SECONDS: 600,
    NAP_WORKER_CONCURRENCY: users * 2,
    // A fixture composed with `claims: null` hears no claim wake-ups, so its worker polls.
    NAP_WORKER_FALLBACK_POLL_SECONDS: 5,
    // A fixture ends by being killed; short enough that a teardown that reaches it does not hang.
    NAP_DRAIN_TIMEOUT_SECONDS: 5,
    NAP_CAPTURE_CONCURRENCY: 1,
  };
}
