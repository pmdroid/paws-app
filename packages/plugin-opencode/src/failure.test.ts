import { expect, test } from "bun:test";
import { openCodeFailure } from "./runner";

const now = 1_800_000_000_000;
const failure = (message: string, data = {}) =>
  openCodeFailure({ code: -32603, data, message, now });

test("Google's monthly allowance is a usage limit with its reset time", () => {
  const text = (reset: string) =>
    `You've reached your monthly Google AI Ultra plan allowance in third-party apps.${reset} Switch to a Gemini API key.`;
  expect(failure(text(" It resets in 5h 18m."))).toEqual({
    kind: "usage_limit",
    resetsAt: now + 318 * 60_000,
  });
  expect(failure(text(""))).toEqual({ kind: "usage_limit" });
});

/* Why: No code or name of OpenCode's own is known, so only a provider's words that it passes on make a kind. A kind without such a word is "unknown". */
test("a provider's message keeps its meaning", () => {
  expect(failure("Insufficient credits. Add more.")).toEqual({
    kind: "usage_limit",
    keyUsedUp: true,
  });
  expect(failure("Rate limit exceeded. Retry in 20 seconds")).toEqual({
    kind: "usage_limit",
    resetsAt: now + 20_000,
  });
  expect(failure("Internal error: overloaded_error").kind).toBe("provider");
  expect(failure("Unknown model x").kind).toBe("model_missing");
  expect(failure("prompt is too long: 210000 tokens").kind).toBe("context_too_long");
  expect(failure("Please sign in").kind).toBe("unknown");
  expect(failure("The request was refused").kind).toBe("unknown");
  expect(failure("Internal error", { code: "new" }).kind).toBe("unknown");
});
