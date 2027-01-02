import { CodeHostError } from "./code-host-error";
import {
  IssueSourceRateLimit,
  isIssueSourceRateLimit,
  issueSourceRateLimitIn,
} from "./issue-source-rate-limit";
import { describe, expect, test } from "bun:test";
import {
  AgentServiceError,
  HostDiskFullError,
  hostDiskFullReason,
  isAgentServiceError,
  isHostDiskFull,
  isTransient,
  normalizeFailure,
  resumeRetrySpreadMs,
} from "./failure";
import { PawsShutdown, RunnerSlotsBusyError } from "./user-facing-error";

function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

describe("isTransient", () => {
  test.each([
    ["a tracker's rate limit", new IssueSourceRateLimit(5_000)],
    ["a runner that restarted or lost its lease", named("RunnerWorkFencedError")],
    ["a runner failover that ran out of runners", named("RetryableRunnerError")],
    ["an agent usage limit", named("UsageLimitPause")],
    ["no paired runner right now", named("RunnerUnavailableError")],
    [
      "a Git fetch that kept timing out",
      new Error("fetch failed: Connection timed out", { cause: named("GitTransportError") }),
    ],
    ["Paws restarting", new PawsShutdown()],
    ["a request timeout", new DOMException("The operation timed out.", "TimeoutError")],
    ["a host outage", new CodeHostError("unavailable", "temporary")],
    ["a host rate limit", new CodeHostError("rate_limited", "temporary")],
    ["a reset connection", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    [
      "a failed fetch with a network cause",
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
      }),
    ],
    ["a failed fetch without a cause", new TypeError("fetch failed")],
    ["a server error status", Object.assign(new Error("GitHub 502"), { status: 502 })],
    ["a secondary rate limit status", Object.assign(new Error("GitHub 429"), { status: 429 })],
    [
      "a transient cause wrapped twice",
      new Error("outer", { cause: new Error("middle", { cause: named("TimeoutError") }) }),
    ],
  ])("%s is transient", (_label, error) => {
    expect(isTransient(error)).toBe(true);
  });

  test.each([
    ["a plain error", new Error("Implementer did not report a concrete session model")],
    ["an illegal transition", named("TransitionRejectedError", "illegal_transition")],
    ["a user-facing refusal", new RunnerSlotsBusyError()],
    ["a client error status", Object.assign(new Error("GitHub 404"), { status: 404 })],
    ["a git failure", named("GitCommandError", "git push failed")],
    ["a string", "RATELIMITED"],
    ["nothing", undefined],
    [
      "a transient cause nested too deep",
      new Error("1", {
        cause: new Error("2", {
          cause: new Error("3", { cause: new Error("4", { cause: named("TimeoutError") }) }),
        }),
      }),
    ],
  ])("%s is terminal", (_label, error) => {
    expect(isTransient(error)).toBe(false);
  });
});

describe("HTTP statuses and rate limits", () => {
  test.each([
    [200, undefined, false],
    [200, 5_000, false],
    [400, undefined, false],
    [401, undefined, false],
    [403, undefined, false],
    [403, 0, true],
    [403, 5_000, true],
    [404, 5_000, false],
    [422, undefined, false],
    [429, undefined, true],
    [500, undefined, true],
    [599, undefined, true],
    [600, undefined, false],
  ])("status %d, asked again after %p, is transient: %s", (status, retryAfterMs, expected) => {
    const error = Object.assign(new Error("The tracker refused"), { status, retryAfterMs });
    expect(isTransient(error)).toBe(expected);
    expect(isTransient(new Error("wrapped", { cause: error }))).toBe(expected);
  });

  test("a tracker's rate limit is found by its class, also as a cause, and never by its text", () => {
    const limit = new IssueSourceRateLimit(5_000, "Zzyzx");
    const wrapped = new Error("wrapped", { cause: new Error("again", { cause: limit }) });
    for (const error of [limit, wrapped]) {
      expect(isTransient(error)).toBe(true);
      expect(issueSourceRateLimitIn(error)?.retryAfterMs).toBe(5_000);
    }
    expect(isIssueSourceRateLimit(wrapped)).toBe(false);
    const sameText = new Error(new IssueSourceRateLimit(5_000).message);
    expect(isTransient(sameText)).toBe(false);
    expect(issueSourceRateLimitIn(sameText)).toBeNull();
  });

  test("transient git stderr uses the shared classifier", () => {
    expect(
      isTransient(
        Object.assign(new Error("git failed"), { stderr: "remote: Service unavailable" }),
      ),
    ).toBe(true);
  });
});

test("resume retry spread keeps at least eighty percent of the delay and caps spread at five seconds", () => {
  expect(resumeRetrySpreadMs(1, () => 0.99)).toBe(0);
  expect(resumeRetrySpreadMs(5_000, () => 0)).toBe(0);
  expect(resumeRetrySpreadMs(5_000, () => 0.99)).toBe(990);
  expect(resumeRetrySpreadMs(60_000, () => 0.99)).toBe(4_950);
});

test("agent service errors are the provider's temporary failures, not the task's", () => {
  for (const message of [
    "Internal error",
    "Internal error: API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.",
    "API Error: 529 overloaded_error",
    "API Error: 503 Service Unavailable",
    "Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)",
    "model is at capacity",
  ])
    expect(isAgentServiceError(message), message).toBe(true);
  for (const message of [
    undefined,
    "You've hit your session limit. Retry-After: 120",
    "Candidate attribution rejected: every new commit must use the authorized App bot as author",
    "Run stopped (max_tokens).",
    "API Error: 400 invalid_request_error",
    "Runner is at capacity.",
    "Selected model is unavailable.",
  ])
    expect(isAgentServiceError(message), String(message)).toBe(false);
  expect(isTransient(new AgentServiceError("Internal error"))).toBe(true);
});

describe("a full disk", () => {
  test.each(["Out of diskspace", "No space left on device", "ENOSPC"])(
    "a git error naming %s is transient",
    (text) => {
      const git = Object.assign(new Error("git push failed"), {
        name: "GitCommandError",
        stderr: `fatal: ${text}`,
      });
      expect(isHostDiskFull(git)).toBe(true);
      expect(isTransient(git)).toBe(true);
      expect(isTransient(new Error("push rejected", { cause: git }))).toBe(true);
    },
  );

  test.each([
    [{ code: "ERR_POSTGRES_CONNECTION_REFUSED" }, true],
    [{ code: "ERR_POSTGRES_CONNECTION_CLOSED" }, true],
    [{ code: "ERR_POSTGRES_IDLE_TIMEOUT" }, true],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01" }, true],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P02" }, true],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P03" }, true],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "08006" }, true],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "23503" }, false],
    [{ code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" }, false],
    [{ code: "23505" }, false],
  ])("a Postgres error %j is transient: %s", (fields, expected) => {
    const error = Object.assign(new Error("database error"), { name: "PostgresError" }, fields);
    expect(isTransient(error)).toBe(expected);
    expect(isTransient(new Error("Failed query: select 1", { cause: error }))).toBe(expected);
  });

  test("a filesystem ENOSPC code is transient", () => {
    expect(isTransient(Object.assign(new Error("write failed"), { code: "ENOSPC" }))).toBe(true);
  });

  test("the stored error text keeps the path and the space left", () => {
    const error = new HostDiskFullError("/tmp", 12 * 1024 ** 2, "fatal: Out of diskspace");
    expect(hostDiskFullReason(`push failed: ${error.message}`)).toBe(
      "Paws's host is out of disk space (/tmp, 12 MB left)",
    );
    expect(hostDiskFullReason("fatal: No space left on device")).toBe(
      "Paws's host is out of disk space",
    );
    expect(hostDiskFullReason("push failed: permission denied")).toBeNull();
  });
});

test("normalization recognizes the stored key without guessing other issue references", () => {
  expect(normalizeFailure("web-412 failed on PAS-1", "web-412")).toBe("<id> failed on PAS-#");
  expect(normalizeFailure("web-4120 and web-412", "web-412")).toBe("web-# and <id>");
});
