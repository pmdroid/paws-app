import { expect, test } from "bun:test";
import type { AgentError } from "../../../src/plugins/api";
import { codexFailure } from "./failure";

const now = Date.parse("2026-10-13T12:00:00Z");
const failure = (error: Partial<AgentError>) =>
  codexFailure({ code: -32603, data: {}, message: "Internal error", now, ...error });
const named = (codexErrorInfo: unknown) =>
  failure({
    data: { message: "Codex turn failed.", codexErrorInfo },
    message: "Internal error: Codex turn failed.",
  });

test("the adapter's own code for a spent plan is a usage limit, whatever its words", () => {
  const message = "Words that Paws has never seen";
  expect(failure({ code: -32003, message })).toEqual({ kind: "usage_limit" });
  const resetsAt = now + 3_600_000;
  expect(
    failure({
      code: -32003,
      message,
      data: { poolId: "codex", resetsAt: new Date(resetsAt).toISOString() },
    }),
  ).toEqual({ kind: "usage_limit", resetsAt });
  expect(failure({ code: -32003, message: "Your project has reached its spend limit." })).toEqual({
    kind: "usage_limit",
    keyUsedUp: true,
  });
});

test("each of Codex's names has one kind", () => {
  for (const [kind, names] of Object.entries({
    usage_limit: ["usageLimitExceeded", "rateLimitExceeded"],
    signed_out: ["unauthorized"],
    provider: ["serverOverloaded"],
    model_missing: ["modelNotFound"],
    context_too_long: ["contextWindowExceeded"],
    refusal: ["cyberPolicy", "misalignmentPolicyViolation"],
    unknown: ["internalServerError", "badRequest", "other", "aNameFromNextYear", "constructor"],
  }))
    for (const name of names) expect([name, named(name).kind]).toEqual([name, kind]);
  for (const name of ["apiKey", "project", "organization"])
    expect(named(`${name}SpendLimitExceeded`)).toEqual({ kind: "usage_limit", keyUsedUp: true });
});

test("a failed connection is told apart by its HTTP status", () => {
  const status = (httpStatusCode: number | null) =>
    named({ responseTooManyFailedAttempts: { httpStatusCode } }).kind;
  expect(status(401)).toBe("signed_out");
  expect(status(403)).toBe("provider");
  expect(status(429)).toBe("usage_limit");
  expect(status(529)).toBe("provider");
  expect(status(500)).toBe("unknown");
  expect(status(null)).toBe("unknown");
});

test("Codex's sentences give the kind when a review command has nothing else", () => {
  const said = (message: string) => failure({ code: null, message }).kind;
  expect(
    said("Reconnecting... 2/5 (Selected model is at capacity. Please try a different model.)"),
  ).toBe("provider");
  expect(said("Runner is at capacity.")).toBe("unknown");
  expect(said("codex exited 1: 3 tests failed")).toBe("unknown");
});

test("the usage limit's sentence gives its reset in local time", () => {
  const limit =
    "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at";
  const at = new Date(2026, 10, 9, 8, 31).getTime();
  const reset = (time: string) => failure({ code: null, message: `${limit} ${time}.`, now: at });
  expect(reset("Nov 11th, 2026 6:35 AM")).toEqual({
    kind: "usage_limit",
    resetsAt: new Date(2026, 10, 11, 6, 35).getTime(),
  });
  expect(reset("6:35 PM")).toEqual({
    kind: "usage_limit",
    resetsAt: new Date(2026, 10, 9, 18, 35).getTime(),
  });
  expect(reset("6:35 AM")).toEqual({
    kind: "usage_limit",
    resetsAt: new Date(2026, 10, 10, 6, 35).getTime(),
  });
  expect(reset("Nov 1st, 2026 6:35 AM")).toEqual({ kind: "usage_limit" });
});
