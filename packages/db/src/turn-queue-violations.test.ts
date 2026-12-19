import { describe, expect, it } from "vitest";
import { isSessionAlreadyLeased, isSubmissionTaken } from "./turn-queue-violations.ts";

/** What the postgres driver raises for a unique violation. */
function violation(constraint: string, code = "23505") {
  return { code, constraint_name: constraint };
}

/** How Drizzle wraps it: a `Failed query` error with the driver's on `.cause`. */
function wrapped(cause: unknown, depth = 1): unknown {
  let error = cause;
  for (let n = 0; n < depth; n += 1) error = { message: "Failed query: …", cause: error };
  return error;
}

describe("isSessionAlreadyLeased", () => {
  it("is the one-leased-per-session index firing, raised directly or wrapped by Drizzle", () => {
    expect(isSessionAlreadyLeased(violation("turn_requests_one_leased_per_session"))).toBe(true);
    expect(isSessionAlreadyLeased(wrapped(violation("turn_requests_one_leased_per_session")))).toBe(
      true,
    );
  });

  it("is not any other unique violation, nor that constraint under another SQLSTATE", () => {
    expect(isSessionAlreadyLeased(wrapped(violation("turn_requests_pkey")))).toBe(false);
    expect(
      isSessionAlreadyLeased(wrapped(violation("turn_requests_one_leased_per_session", "23503"))),
    ).toBe(false);
  });

  it("walks at most eight links of the cause chain, and stops at one that is not an object", () => {
    const leased = violation("turn_requests_one_leased_per_session");
    expect(isSessionAlreadyLeased(wrapped(leased, 7))).toBe(true);
    expect(isSessionAlreadyLeased(wrapped(leased, 8))).toBe(false);
    expect(isSessionAlreadyLeased({ cause: "text" })).toBe(false);
    // A function is not an object to the walk, even one carrying a violation's fields.
    const callable = Object.assign(() => {}, violation("turn_requests_one_leased_per_session"));
    expect(isSessionAlreadyLeased({ cause: callable })).toBe(false);
    expect(isSessionAlreadyLeased(null)).toBe(false);
    expect(isSessionAlreadyLeased("23505")).toBe(false);
  });
});

describe("isSubmissionTaken", () => {
  it("is a steer's id colliding with its own row or with the turn request it fell back to", () => {
    expect(isSubmissionTaken(wrapped(violation("turn_steers_pkey")))).toBe(true);
    expect(isSubmissionTaken(wrapped(violation("turn_requests_pkey")))).toBe(true);
  });

  it("is not another unique violation, and reads only the outermost one in the chain", () => {
    expect(isSubmissionTaken(wrapped(violation("turn_requests_one_leased_per_session")))).toBe(
      false,
    );
    expect(isSubmissionTaken(wrapped(violation("turn_steers_pkey", "23503")))).toBe(false);
    const outer = {
      ...violation("turn_requests_one_leased_per_session"),
      cause: violation("turn_steers_pkey"),
    };
    expect(isSubmissionTaken(outer)).toBe(false);
    expect(isSubmissionTaken(undefined)).toBe(false);
  });
});
