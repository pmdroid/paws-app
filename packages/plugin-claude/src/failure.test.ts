import { expect, test } from "bun:test";
import type { AgentError } from "../../../src/plugins/api";
import { claudeFailure } from "./failure";

const now = Date.parse("2026-10-13T12:00:00Z");
const RESET = now + 3_600_000;
const failure = (error: Partial<AgentError>) =>
  claudeFailure({ code: -32603, data: {}, message: "Internal error", now, ...error });
const named = (errorKind: string, message = "Internal error: something new") =>
  failure({ data: { errorKind }, message });

test("the adapter's own code for a spent plan is a usage limit, whatever its words", () => {
  const message = "Words that Paws has never seen";
  expect(failure({ code: -32003, message })).toEqual({ kind: "usage_limit" });
  expect(
    failure({
      code: -32003,
      message,
      data: { resetsAt: new Date(RESET).toISOString(), errorKind: "rate_limit" },
    }),
  ).toEqual({ kind: "usage_limit", resetsAt: RESET });
  const rateLimit = { status: "rejected", rateLimitType: "five_hour", resetsAt: RESET / 1000 };
  expect(failure({ message, data: { errorKind: "rate_limit", rateLimit } })).toEqual({
    kind: "usage_limit",
    resetsAt: RESET,
  });
  // Why: The window that ends then isn't the one that stopped this request.
  const allowed = { ...rateLimit, status: "allowed" };
  expect(failure({ message, data: { errorKind: "rate_limit", rateLimit: allowed } })).toEqual({
    kind: "usage_limit",
  });
});

test("each of the adapter's names has one kind", () => {
  expect(named("billing_error")).toEqual({ kind: "usage_limit", keyUsedUp: true });
  expect(named("account_on_hold")).toEqual({ kind: "usage_limit", keyUsedUp: true });
  expect(named("authentication_failed")).toEqual({ kind: "signed_out" });
  expect(named("oauth_org_not_allowed")).toEqual({ kind: "signed_out" });
  expect(named("authentication_failed", "API Error: 403 Request not allowed")).toEqual({
    kind: "provider",
  });
  expect(named("authentication_failed", "API Error: 403 OAuth token has been revoked")).toEqual({
    kind: "signed_out",
  });
  for (const name of ["overloaded", "verification_required", "cloud_credential_error"])
    expect(named(name)).toEqual({ kind: "provider" });
  expect(named("model_not_found")).toEqual({ kind: "model_missing" });
  for (const name of ["server_error", "unknown", "no_result", "a_name_from_next_year"])
    expect(named(name)).toEqual({ kind: "unknown" });
});

test("a prompt that is too long has no name of its own, only Anthropic's words", () => {
  expect(named("invalid_request", "Internal error: Prompt is too long")).toEqual({
    kind: "context_too_long",
  });
  expect(named("invalid_request", "API Error: 400 invalid_request_error")).toEqual({
    kind: "unknown",
  });
});

/* Why: A refusal ends a Claude turn with ACP's own stop reason, so no error is known for it. */
test("a refusal in words stays unknown", () => {
  expect(failure({ message: "I can't help with that." })).toEqual({ kind: "unknown" });
});

test("the CLI's sentences give the kind when a review command has nothing else", () => {
  const said = (message: string) => failure({ code: null, message });
  for (const message of [
    "Not logged in · Please run /login",
    "Invalid API key · Please run /login",
  ])
    expect(said(`claude exited 1: ${message}`)).toEqual({ kind: "signed_out" });
  expect(said("There's an issue with the selected model (claude-x).")).toEqual({
    kind: "model_missing",
  });
  expect(said("Credit balance is too low")).toEqual({ kind: "usage_limit", keyUsedUp: true });
  expect(said('API Error: 529 {"type":"overloaded_error"}')).toEqual({ kind: "provider" });
  expect(said("claude exited 1: 3 tests failed")).toEqual({ kind: "unknown" });
});

test("a plan limit names the clock time or the day it resets at", () => {
  const said = (message: string, at = now) =>
    claudeFailure({ code: null, data: {}, message, now: at });
  const until = (time: string) => ({ kind: "usage_limit", resetsAt: Date.parse(time) }) as const;
  expect(said("Internal error: You've hit your weekly limit · resets 4am (UTC)")).toEqual(
    until("2026-10-14T04:00:00Z"),
  );
  expect(said("5-hour limit reached ∙ resets 3:30pm (Europe/Berlin)")).toEqual(
    until("2026-10-13T13:30:00Z"),
  );
  expect(said("You've hit your session limit. Try again in 30 minutes")).toEqual(
    until("2026-10-13T12:30:00Z"),
  );
  const night = Date.parse("2026-10-30T04:10:07Z");
  expect(
    said(
      "claude -p --resume exited 1: You've hit your weekly limit · resets Nov 2, 4am (UTC)",
      night,
    ),
  ).toEqual(until("2026-11-02T04:00:00Z"));
  expect(said("weekly limit reached · resets Jan 3, 9:15pm (Europe/Berlin)", night)).toEqual(
    until("2027-01-03T20:15:00Z"),
  );
  expect(said("weekly limit reached · resets Feb 30, 4am (UTC)", night)).toEqual({
    kind: "usage_limit",
  });
});
