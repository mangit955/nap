/**
 * Whether the sign-in page was arrived at from a social sign-in that came back refused.
 *
 * The API sends every OAuth failure to `/sign-in?error=<code>` (`onAPIError.errorURL` in
 * `apps/api/src/auth/auth.ts`). Without reading it the form comes back exactly as it was before
 * the click, which reads as a button that does nothing.
 */

import { signInFailureCopy } from "./failure-copy.ts";

/** Named by better-auth, which puts the code under this key on its error redirect. */
export const SIGN_IN_ERROR_PARAM = "error";

/**
 * The notice to show, or nothing.
 *
 * A repeated key arrives as an array; the first is the one better-auth wrote, since it builds
 * the query with `URLSearchParams` and nothing else adds to it. An empty code is still a refusal
 * — the generic sentence is right for it.
 */
export function signInErrorNotice(value: string | string[] | undefined): string | undefined {
  const code = Array.isArray(value) ? value[0] : value;
  if (code === undefined) return undefined;

  const copy = signInFailureCopy(code);
  return `${copy.title} ${copy.action}`;
}
