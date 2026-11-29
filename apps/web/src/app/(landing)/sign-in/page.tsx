import { LiveSignIn } from "../../../auth/live-sign-in.tsx";
import { EXPIRED_PARAM, expiredNotice } from "../../../errors/expired-session.ts";
import { SIGN_IN_ERROR_PARAM, signInErrorNotice } from "../../../errors/sign-in-error.ts";

/**
 * The way in — and the place a session that has expired lands, since every route needs one.
 *
 * Those two arrivals are different. One person came here to sign in; the other was working, and
 * the page went out from under them. The second is owed a sentence saying why, which is what the
 * `expired` parameter carries. So is a third: somebody whose Google or GitHub sign-in the API
 * refused, which it sends back here with an `error` code.
 *
 * **`searchParams` is a Promise in this version of Next** — verified in
 * `node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/page.md`, not
 * recalled; older versions hand back a plain object and awaiting one is the difference between
 * this working and rendering nothing.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const refused = signInErrorNotice(params[SIGN_IN_ERROR_PARAM]);

  // The front page offers signing up and signing in as separate things, so the page has to open
  // on the one that was asked for — a Sign up button landing on a sign-in form is a small lie,
  // and small lies in an auth flow are where people decide a product is careless.
  return (
    <LiveSignIn
      // The refusal first: it is about the click that just happened, and the API's error redirect
      // never carries `expired` anyway.
      notice={refused ?? expiredNotice(params[EXPIRED_PARAM])}
      initialMode={params.mode === "sign-up" ? "sign-up" : "sign-in"}
      // A refusal keeps a guest here as `upgrade=1` does. A guest can only have pressed Google or
      // GitHub on the upgrade page, since this one otherwise sends them back to their trial, and
      // the error redirect drops the parameter. Without this the guest's session moved them on
      // to the dashboard before the notice could be read.
      upgrade={params.upgrade === "1" || refused !== undefined}
    />
  );
}
