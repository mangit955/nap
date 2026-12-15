import { describe, expect, it } from "vitest";
import { isBillingRefusalText } from "./billing-refusal.ts";

describe("isBillingRefusalText", () => {
  it.each([
    "Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/19f7",
    "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
    "This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens",
    "Your credit balance is too low to access the Anthropic API.",
    "You have no credits remaining",
  ])("knows a billing refusal: %s", (text) => {
    expect(isBillingRefusalText(text)).toBe(true);
  });

  it.each([
    "Rate limit exceeded: free-models-per-min",
    "Your chosen model requires moderation and your input was flagged",
    "stream disconnected",
    "The turn was cancelled.",
    "",
    null,
    undefined,
  ])("leaves anything else alone: %s", (text) => {
    expect(isBillingRefusalText(text)).toBe(false);
  });
});
