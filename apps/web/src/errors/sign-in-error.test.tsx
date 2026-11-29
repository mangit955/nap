/**
 * `.tsx` with no JSX, for the same reason as `failure-copy.test.tsx`: the filename picks the
 * vitest project. What the page shows for each code is pinned by `sign-in/page.test.tsx`; these
 * are the URL shapes it would be awkward to reach through a rendered page.
 */

import { describe, expect, it } from "vitest";
import { signInErrorNotice } from "./sign-in-error.ts";

const GENERIC = signInErrorNotice("not_a_code_anybody_sends");

describe("signInErrorNotice", () => {
  it("says nothing when there is no code", () => {
    expect(signInErrorNotice(undefined)).toBeUndefined();
  });

  it("reads the first of a repeated key", () => {
    expect(signInErrorNotice(["account_not_linked", "state_mismatch"])).toBe(
      signInErrorNotice("account_not_linked"),
    );
  });

  it("still explains an empty code", () => {
    expect(signInErrorNotice("")).toBe(GENERIC);
  });

  it.each(["constructor", "toString", "__proto__"])("gives %s the generic notice", (code) => {
    // A lookup on an object literal would find the prototype's members for these.
    expect(signInErrorNotice(code)).toBe(GENERIC);
  });
});
