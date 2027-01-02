import { expect, test } from "bun:test";
import { providerFailure, resetTime } from "./agent-failure";

const now = Date.parse("2026-10-13T12:00:00Z");

test("a provider's message means the same whichever agent passes it on", () => {
  for (const [kind, messages] of Object.entries({
    key_used_up: [
      "insufficient_quota",
      "Your credit balance is too low to access the Anthropic API.",
      "You exceeded your current quota, please check your plan and billing details.",
      "Your team has either used all available credits or reached its monthly spending limit.",
      "Insufficient credits. Add more using https://openrouter.ai/credits",
      "This request requires more credits, or fewer max_tokens.",
    ],
    usage_limit: ["Rate limit exceeded; resets soon", "HTTP 429", "quota_exceeded"],
    provider: [
      "API error 529 overloaded_error",
      "This service is not available in your region",
      "unsupported_country_region_territory",
      "status code: 529",
    ],
    model_missing: ["model: claude-x not found", "The model `gpt-x` does not exist"],
    context_too_long: [
      "This model's maximum context length is 128000 tokens.",
      "context_length_exceeded",
    ],
    unknown: [
      "Authentication required",
      "Request failed",
      "Quota 75% remaining",
      "Rate limits are configurable",
      "429 records processed",
      "3 tests failed",
      "API Error: 500 Internal server error",
    ],
  }))
    for (const message of messages)
      expect([message, providerFailure(message)]).toEqual([message, kind]);
});

test("the end of a limit is read only from a time that is still to come", () => {
  const at = (message: string) => resetTime(message, now);
  expect(at("Rate limit exceeded; resets at 2026-10-13T13:30:00Z")).toBe(now + 5_400_000);
  expect(at("Try again in 30 minutes")).toBe(now + 1_800_000);
  expect(at("Try again in 2h 30m")).toBe(now + 9_000_000);
  expect(at("HTTP 429\nRetry-After: 120")).toBe(now + 120_000);
  expect(at("HTTP 429\nRetry-After: 0")).toBe(now);
  expect(at("quota_exceeded\nRetry-After: Tue, 13 Oct 2026 14:00:00 GMT")).toBe(now + 7_200_000);
  expect(at("quota exhausted; resets at 2025-10-13T13:30:00Z")).toBeNull();
  expect(at("quota exhausted")).toBeNull();
});
