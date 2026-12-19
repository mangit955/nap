/**
 * Which unique violations `postgres-turn-queue.ts` expects, and so treats as an answer rather than
 * an error: a worker losing the race for a session, and a message's id already taken by a retry.
 */

/** Postgres's unique violation. Here it means another worker already holds the session. */
const UNIQUE_VIOLATION = "23505";

/** The partial unique index that *is* the one-in-flight-per-session rule. */
const ONE_LEASED_PER_SESSION = "turn_requests_one_leased_per_session";

/**
 * The primary keys a steer's id can collide on: its own row, or the turn request it fell back to.
 * Two retries of one message racing is the only ordinary way to reach either.
 */
const SUBMISSION_KEYS = new Set(["turn_steers_pkey", "turn_requests_pkey"]);

/** Whether this failure is a message's id already being taken, by a retry of the same message. */
export function isSubmissionTaken(error: unknown): boolean {
  const [constraint] = uniqueViolations(error);
  return constraint !== undefined && SUBMISSION_KEYS.has(constraint);
}

/**
 * Whether this failure is the partial unique index saying another worker holds the session.
 *
 * The **constraint name is checked as well as the SQLSTATE**, so a unique violation from any other
 * index stays an error rather than being mistaken for a lost race and quietly retried.
 */
export function isSessionAlreadyLeased(error: unknown): boolean {
  return uniqueViolations(error).includes(ONE_LEASED_PER_SESSION);
}

/**
 * The constraint of each unique violation in this failure's cause chain, outermost first.
 *
 * Drizzle wraps whatever the driver raised in a `Failed query: …` error and puts the original on
 * `.cause`, so the chain is walked rather than the top-level error read — the same shape
 * `isTransientAppendFailure` deals with. The walk stops at the first link that is not an object.
 */
function uniqueViolations(error: unknown): string[] {
  const constraints: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current !== "object") break;
    const { code, constraint_name: constraint } = current as {
      code?: unknown;
      constraint_name?: unknown;
    };
    if (code === UNIQUE_VIOLATION && typeof constraint === "string") constraints.push(constraint);
    current = (current as { cause?: unknown }).cause;
  }
  return constraints;
}
