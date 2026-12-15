/**
 * What every failure in this app says, in one place.
 *
 * Three surfaces can go wrong — the transcript, the preview pane, the box you type into — and
 * left to themselves each grows its own vocabulary for the same event. One turn failing would be
 * "sandbox unavailable" in the chat, "The sandbox didn't start" in the preview and a red line by
 * the input, which reads as three problems rather than one.
 *
 * **Every entry names a recovery, and the recoveries differ on purpose.** That is the whole
 * point: "try again" is right for a sandbox that failed to come up and actively wrong for a turn
 * that ran out of budget, where an identical retry spends the whole allowance again and stops in
 * the same place. A model that declined needs a rephrase, not a retry of the words it declined.
 *
 * **The server's own sentence is kept as `detail` rather than replaced.** It is the part that
 * distinguishes this failure from the next one, and the rate limiter in particular already writes
 * a better sentence than anything that could be reconstructed here from a status code.
 *
 * Keyed as a `Record` over the reason union, so another failure reason added in `@nap/shared`
 * fails typecheck here rather than rendering an empty box.
 */

import type { NapEventOf } from "@nap/shared/events";

type TurnFailureReason = NapEventOf<"turn.failed">["payload"]["reason"];

/**
 * What the user should do next.
 *
 * `none` is a real answer, not a gap: a turn the user cancelled needs no recovery, and offering
 * one would imply something went wrong when nothing did.
 */
export type Recovery =
  | "retry"
  | "rephrase"
  | "wait"
  | "close-project"
  | "sign-in"
  /**
   * Fix the key: paste one, or top up the one in use. The only recovery that unlocks something
   * rather than undoing it.
   */
  | "add-key"
  | "none";

export type FailureCopy = {
  /** A short sentence naming what failed, in the user's vocabulary rather than the system's. */
  title: string;
  /** The specific part — usually what the server said. Never empty. */
  detail: string;
  recovery: Recovery;
  /** What the recovery is, in words, whether or not a control is offered alongside it. */
  action: string;
};

/** Shown when the server said nothing useful, so `detail` is never blank. */
const NO_DETAIL: Record<TurnFailureReason, string> = {
  sandbox_unavailable: "The workspace did not report a reason.",
  model_unavailable: "The provider didn't say for how long.",
  billing_refused: "The provider said the key is over its spending limit or out of credit.",
  internal: "The server did not report a reason.",
  refusal: "The model gave no reason.",
  budget_exceeded: "The turn used its whole allowance of steps.",
  cancelled: "You stopped it.",
};

const TURN_COPY: Record<TurnFailureReason, Omit<FailureCopy, "detail">> = {
  sandbox_unavailable: {
    title: "The workspace couldn't start.",
    recovery: "retry",
    action: "Send the message again — a new workspace is created from your last saved state.",
  },
  model_unavailable: {
    title: "The model is busy right now.",
    // `retry` rather than `wait`, unlike this API's own rate limiter below. There the message
    // is still sitting in the composer and the person re-sends it themselves; here it is
    // already in the transcript, and `retry` is what puts a button under it that sends the
    // same words again. The waiting is said in the action instead.
    recovery: "retry",
    action: "Give it a few seconds, then send the message again.",
  },
  billing_refused: {
    title: "The API key ran out of budget.",
    // No retry button: the same message on the same key is refused the same way, and neither
    // waiting nor another model changes that. The fix is with whoever holds the key; the detail
    // is the provider's own sentence, which usually links to the page where it is done.
    recovery: "add-key",
    action:
      "On the free model, add your own key to keep going. On your own key, add credit or raise its spending limit with your model provider, then send the message again.",
  },
  internal: {
    title: "The agent stopped partway through.",
    recovery: "retry",
    // Worth saying: a failed turn commits nothing, so a retry starts from the same place rather
    // than on top of a half-finished edit.
    action: "Send the message again. Nothing was saved, so this starts from where you were.",
  },
  refusal: {
    title: "The model declined this request.",
    recovery: "rephrase",
    action: "Try describing it a different way, or ask for something narrower.",
  },
  budget_exceeded: {
    title: "The turn ran out of room before finishing.",
    recovery: "rephrase",
    // Deliberately not a retry: the same request would spend the same budget and stop in the
    // same place, which is the least useful thing this could suggest.
    action: "Ask for a smaller piece of it — one screen or one feature at a time.",
  },
  cancelled: {
    title: "You stopped this turn.",
    recovery: "none",
    action: "Send another message whenever you're ready.",
  },
};

export function turnFailureCopy(reason: TurnFailureReason, message: string): FailureCopy {
  const trimmed = message.trim();

  return { ...TURN_COPY[reason], detail: trimmed === "" ? NO_DETAIL[reason] : trimmed };
}

/**
 * Copy for a request the server refused outright, before any turn existed.
 *
 * Keyed on the `code` the API sends rather than on the status, because 409 already means several
 * things in this API and the code is the part written to be read by a program.
 */
export function requestFailureCopy(
  status: number,
  code: string | undefined,
  message: string,
): FailureCopy {
  const trimmed = message.trim();

  if (code === "rate_limited") {
    return {
      title: "You've sent a lot of messages.",
      // The server computed the wait from a sliding window; nothing here could reconstruct it.
      detail: trimmed === "" ? "The hourly limit has been reached." : trimmed,
      recovery: "wait",
      action: "Your message is still in the box — send it again once the wait is up.",
    };
  }

  if (code === "sandbox_quota_exceeded") {
    return {
      title: "Too many projects are running.",
      detail: trimmed === "" ? "You are at the limit of running projects." : trimmed,
      recovery: "close-project",
      action: "Put one away from its menu in the project list, then send this again.",
    };
  }

  if (code === "byok_required") {
    // Whether a free model is there to fall back on is the deployment's to say, and its message
    // says it: one with a free tier names the way out, one without says a key is the only one.
    return {
      title: "This needs your own API key.",
      detail: trimmed === "" ? "Turns run on your own model account." : trimmed,
      recovery: "add-key",
      action: "Add a key, then send this again.",
    };
  }

  if (code === "model_media_unsupported") {
    return {
      title: "That model cannot use these references.",
      detail: trimmed === "" ? "Your message and attachments have been kept." : trimmed,
      recovery: "none",
      action: "Choose a model with image input or remove the attachments before sending.",
    };
  }

  if (status === 401) {
    return {
      title: "Your session expired.",
      detail: "Sessions end after a while, and this one has.",
      recovery: "sign-in",
      action: "Sign in again to pick up where you left off.",
    };
  }

  return {
    title: "The server didn't accept that message.",
    detail: trimmed === "" ? `The request came back with status ${status}.` : trimmed,
    recovery: "retry",
    action: "Your message is still in the box — send it again.",
  };
}

/** What the sign-in page says about a refused social sign-in: what happened, then what to do. */
export type SignInFailureCopy = Pick<FailureCopy, "title" | "action">;

/**
 * The same sentence for every code that means the round trip lost its own `state` — the cookie
 * set when the person pressed the button did not come back on the provider's callback. A
 * different browser, a blocked cookie, or a sign-in left open too long all look like this.
 */
const STATE_LOST: SignInFailureCopy = {
  title: "We couldn't finish signing you in from this browser.",
  action: "Try again from this page. If it keeps happening, allow cookies for this site.",
};

/**
 * Keyed on the `error` code better-auth puts on its redirect to `/sign-in`. These are the codes
 * in better-auth's installed source that a person can cause or fix themselves; every other one,
 * from a provider that would not answer to a database that would not write, gets the generic
 * sentence below. A `Map` rather than an object literal, so that a code which happens to be
 * `constructor` or `toString` finds nothing.
 *
 * **No entry names a provider.** The redirect carries the code and nothing about which button
 * was pressed, and a page offering both Google and GitHub cannot tell them apart from here.
 */
const SIGN_IN_COPY = new Map<string, SignInFailureCopy>([
  // An account with the same email exists and was not linked: better-auth refuses to attach a
  // provider to an account whose own email is unverified (`requireLocalEmailVerified`). That is
  // every email-and-password account here, so the password is usually the way in. It can also be
  // an account first made through a provider on an unverified address, so the sentence names the
  // first way in rather than assuming a password exists.
  [
    "account_not_linked",
    {
      title: "An account with this email already exists, so we didn't sign you in that way.",
      action:
        "Sign in the way you did the first time, usually with that account's email and password.",
    },
  ],
  ["state_mismatch", STATE_LOST],
  ["state_not_found", STATE_LOST],
  ["state_invalid", STATE_LOST],
  // Passed through from the provider. Usually the person pressed Cancel on its consent screen,
  // but the provider can also deny the request itself, so this neither says they cancelled nor
  // blames them for it.
  [
    "access_denied",
    {
      title: "The sign-in was declined before it finished.",
      action: "If you didn't mean to stop, try again.",
    },
  ],
]);

/**
 * Deliberately does not repeat the code. `unable_to_get_user_info` is a word in a log, not a
 * sentence, and the redirect's `error_description` is the provider's text, which this page has
 * no reason to trust or to show.
 */
const SIGN_IN_UNKNOWN: SignInFailureCopy = {
  title: "That sign-in didn't finish.",
  action: "Try again, or sign in with your email and password.",
};

export function signInFailureCopy(code: string): SignInFailureCopy {
  return SIGN_IN_COPY.get(code) ?? SIGN_IN_UNKNOWN;
}
