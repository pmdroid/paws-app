import { expect, test } from "bun:test";
import { AccountRedaction } from "../acp";
import { redactGitHubTokens, RunnerEventSchema } from "../runner-protocol";
import { accountSafeEvent } from "./account-events";

test("a renewed account stays out of live messages and the runner refuses secret tool arguments", () => {
  const keys = new AccountRedaction();
  keys.remember(["synthetic-first"]);
  keys.refresh = () => keys.remember(["synthetic-second"]);
  expect(
    accountSafeEvent({ type: "reply", text: "synthetic-first synthetic-second" }, keys),
  ).toEqual({ type: "reply", text: "[redacted] [redacted]" });
  const artifact = {
    id: crypto.randomUUID(),
    path: "result",
    displayName: "result",
    mimeType: "application/synthetic-second",
    sha256: "0".repeat(64),
    sizeBytes: 1,
    attachToIssue: false,
  };
  expect(() =>
    accountSafeEvent({ type: "artifact", requestId: artifact.id, artifact }, keys),
  ).toThrow("contains the account sign-in");
  const tool = {
    type: "tool",
    requestId: "request",
    name: "example",
    arguments: { "synthetic-second": true },
  } as const;
  expect(() => accountSafeEvent(tool, keys)).toThrow("contains the account sign-in");
  expect(accountSafeEvent({ ...tool, arguments: { accepted: true } }, keys)).toEqual({
    ...tool,
    arguments: { accepted: true },
  });
});

test("short keys cannot corrupt a Closeout attempt or a plan state", () => {
  const keys = new AccountRedaction();
  keys.remember(["started", "failed", "a", "pending"]);
  const check = {
    head: "a".repeat(40),
    id: "test",
    kind: "test",
    command: "example",
    attempt: 1,
    maxAttempts: 2,
  };
  const content = "a".repeat(200);
  const plan = accountSafeEvent({ type: "plan", steps: [{ status: "pending", content }] }, keys);
  expect(RunnerEventSchema.parse(plan)).toMatchObject({ steps: [{ content: "*".repeat(200) }] });
  const tail = "a".repeat(550000);
  const output = accountSafeEvent(
    {
      type: "closeout",
      progress: { ...check, type: "output", tail, bytes: tail.length, elapsedMs: 2 },
    },
    keys,
  );
  expect(RunnerEventSchema.safeParse(output).success).toBe(true);
  for (const stage of [
    { type: "started" },
    { type: "output", tail: "a", bytes: 1, elapsedMs: 2 },
    {
      type: "finished",
      state: "failed",
      exitCode: 1,
      timedOut: false,
      durationMs: 10,
      stdout: "a",
      stderr: "a",
      truncated: false,
    },
  ] as const) {
    const event = accountSafeEvent({ type: "closeout", progress: { ...check, ...stage } }, keys);
    expect(RunnerEventSchema.parse(event)).toMatchObject({
      type: "closeout",
      progress: { type: stage.type, head: check.head, command: "ex*mple" },
    });
    if (stage.type === "finished")
      expect(event).toMatchObject({
        progress: { state: "failed", stdout: "*", stderr: "*" },
      });
    if (stage.type === "output") expect(event).toMatchObject({ progress: { tail: "*" } });
  }
  expect(
    accountSafeEvent({ type: "plan", steps: [{ status: "pending", content: "a" }] }, keys),
  ).toMatchObject({ steps: [{ status: "pending", content: "*" }] });
});

test("a short account key cannot obscure a GitHub prefix before redaction", () => {
  const keys = new AccountRedaction();
  keys.remember(["ghs_"]);
  keys.beforeText = (text) => redactGitHubTokens(text);
  const body = "synthetic".repeat(4);
  const event = accountSafeEvent({ type: "reply", text: "ghs_" + body }, keys);
  expect(event).toEqual({ type: "reply", text: "[redacted]" });
  expect(() => keys.bytes("ghs_" + body)).toThrow("safe session snapshot");
});
