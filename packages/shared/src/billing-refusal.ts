/**
 * A model provider's refusal on billing grounds, in its own words: OpenRouter's for a key over its
 * spending limit ("Key limit exceeded") and for an account out of credit ("Insufficient credits",
 * "requires more credits"), Anthropic's for a key out of credit ("credit balance is too low"), and
 * the wordings Harbor's adapters file as a usage limit for the providers behind them.
 *
 * One list for both readers: the agent's provider layer, which uses it beside the HTTP status to
 * end a turn as `billing_refused`, and the benchmark report, which still has to read the cause out
 * of the message for runs recorded before that reason existed.
 *
 * Narrow on purpose: a rate limit passes on its own and is the harness's to ride out, so it is not
 * here, and anything not matched stays an ordinary failure.
 */
const BILLING_REFUSAL =
  /key limit exceeded|insufficient credits|requires more credits|no credits remaining|credit balance is too low|unpaid invoice/i;

export function isBillingRefusalText(text: string | null | undefined): boolean {
  return typeof text === "string" && BILLING_REFUSAL.test(text);
}
