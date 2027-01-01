import { expect, test } from "bun:test";
import { RepositoryUnavailableError, readyValue } from "../git";
import { CodeHostError } from "../plugins";
import { hostRetryAt } from "./host-fault";

const RESET_AT = Date.UTC(2026, 10, 29, 8, 5);

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected an error");
}

test("a read that GitHub's rate limit stopped says when to try again", () => {
  const read = thrown(() =>
    readyValue({ state: "unavailable", message: "API rate limit exceeded", retryAt: RESET_AT }),
  );
  expect(hostRetryAt(read)).toBe(RESET_AT);
  expect(hostRetryAt(new Error("Could not publish", { cause: read }))).toBe(RESET_AT);
  expect(hostRetryAt(new CodeHostError("rate_limited", "Slow down", { retryAtMs: RESET_AT }))).toBe(
    RESET_AT,
  );
});

test("an outage with no known end has no time to wait for", () => {
  expect(hostRetryAt(new RepositoryUnavailableError("GitHub returned 502"))).toBeNull();
  expect(hostRetryAt(new CodeHostError("unavailable", "GitHub returned 502"))).toBeNull();
  expect(hostRetryAt(new Error("boom"))).toBeNull();
});
