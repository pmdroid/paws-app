import { expect, test } from "bun:test";
import {
  RunnerAccountCapabilitySchema,
  RunnerCommandSchema,
  RunnerHealthResultSchema,
  RunnerHelperResultSchema,
  RunnerResultSchema,
  runnerAccountEchoed,
  runnerCommandEnvelope,
  checkRunnerCommand,
  type RunnerCommand,
  type RunnerAgentRules,
  type RunnerCommandVerifier,
} from "./index";

const account = {
  accountId: "01JACCOUNT0000000000000000",
  bindingId: "01JBINDING0000000000000000",
};
const probe: RunnerCommand = {
  id: "command-1",
  runnerId: "runner-1",
  workspaceId: "workspace-1",
  issuedAt: 1000,
  expiresAt: 2000,
  type: "probe",
  profile: { agent: "claude", model: null },
};

const RULES = new Map<string, RunnerAgentRules>([
  [
    "claude",
    { protocols: ["anthropic-messages"], fullRoute: false, reviews: true, routedReviews: false },
  ],
  [
    "codex",
    { protocols: ["openai-responses"], fullRoute: false, reviews: true, routedReviews: true },
  ],
  [
    "opencode",
    {
      protocols: ["anthropic-messages", "openai-responses", "openai-chat"],
      fullRoute: true,
      reviews: false,
      routedReviews: false,
    },
  ],
]);

function context(overrides: Partial<RunnerCommandVerifier> = {}) {
  let claims = 0;
  const verifier: RunnerCommandVerifier = {
    agentRules: (agent) => RULES.get(agent),
    runnerId: "runner-1",
    workspaceId: "workspace-1",
    now: 1500,
    claimCommand: () => ++claims > 0,
    ...overrides,
  };
  return { verifier, claims: () => claims };
}

test("a command without an account verifies", () => {
  const { verifier } = context();
  expect(checkRunnerCommand(runnerCommandEnvelope(probe), verifier)).toEqual({
    ok: true,
    command: probe,
  });
});

test("a runner refuses a named account it does not hold, before claiming the command", () => {
  const named = { ...probe, account };
  const missing = context();
  expect(checkRunnerCommand(runnerCommandEnvelope(named), missing.verifier)).toEqual({
    ok: false,
    reason: "account_unavailable",
  });
  expect(missing.claims()).toBe(0);
  const other = context({ accountBindings: new Set(["01JOTHER00000000000000000"]) });
  expect(checkRunnerCommand(runnerCommandEnvelope(named), other.verifier).ok).toBe(false);
  const held = context({ accountBindings: new Set([account.bindingId]) });
  expect(checkRunnerCommand(runnerCommandEnvelope(named), held.verifier)).toEqual({
    ok: true,
    command: named,
  });
});

test.each<RunnerCommand["type"]>(["run", "review", "helper", "probe", "login_check"])(
  "%s commands carry an optional account",
  (type) => {
    const shape = RunnerCommandSchema.options.find((option) => option.shape.type.value === type);
    expect(shape?.shape).toHaveProperty("account");
  },
);

test.each<RunnerCommand["type"]>(["cancel", "handover", "checkpoint", "upgrade"])(
  "%s commands carry no account",
  (type) => {
    const shape = RunnerCommandSchema.options.find((option) => option.shape.type.value === type);
    expect(shape?.shape).not.toHaveProperty("account");
  },
);

test("malformed and extra account fields are rejected", () => {
  for (const value of [
    { ...account, accountId: "-claude" },
    { accountId: account.accountId },
    { ...account, email: "person@example.test" },
    null,
  ])
    expect(RunnerCommandSchema.safeParse({ ...probe, account: value }).success).toBe(false);
});

test("heartbeat capability needs a protocol and unique bindings", () => {
  const binding = { bindingId: account.bindingId, agent: "claude" };
  expect(RunnerAccountCapabilitySchema.safeParse({ protocol: 1, bindings: [] }).success).toBe(true);
  expect(
    RunnerAccountCapabilitySchema.safeParse({ protocol: 1, bindings: [binding, binding] }).success,
  ).toBe(false);
  expect(RunnerAccountCapabilitySchema.safeParse({ protocol: 0, bindings: [] }).success).toBe(
    false,
  );
});

test("results echo the command's account exactly", () => {
  const result = {
    executionId: "01J0000000000000000000000A",
    commandId: "command-1",
    role: "implementer" as const,
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
  };
  expect(RunnerResultSchema.parse({ ...result, account }).account).toEqual(account);
  expect(RunnerHealthResultSchema.parse({ ...result, account }).account).toEqual(account);
  expect(RunnerHelperResultSchema.parse({ ...result, text: "ok", account }).account).toEqual(
    account,
  );
  expect(runnerAccountEchoed({}, {})).toBe(true);
  expect(runnerAccountEchoed({ account }, { account: { ...account } })).toBe(true);
  expect(runnerAccountEchoed({ account }, {})).toBe(false);
  expect(runnerAccountEchoed({}, { account })).toBe(false);
  expect(runnerAccountEchoed({ account }, { account: { ...account, bindingId: "other" } })).toBe(
    false,
  );
});

test("wire round trips provider IDs but the runner rejects unsupported agents before claiming", () => {
  for (const agent of ["sample-agent", "unknown", "grok"]) {
    const input = { ...probe, profile: { agent, model: null } };
    expect(RunnerCommandSchema.parse(JSON.parse(JSON.stringify(input)))).toEqual(input);
    const { verifier, claims } = context();
    expect(checkRunnerCommand(runnerCommandEnvelope(input), verifier)).toEqual({
      ok: false,
      reason: "unknown_agent",
    });
    expect(claims()).toBe(0);
  }
  for (const agent of ["", "bad id", "bad/id", "~", "a".repeat(65)])
    expect(
      RunnerCommandSchema.safeParse({ ...probe, profile: { agent, model: null } }).success,
    ).toBe(false);
});

test("legacy reports round trip between old and new endpoints", () => {
  const oldAgents = ["claude", "codex", "opencode"];
  const oldReport = {
    protocol: 1,
    bindings: oldAgents.map((agent) => ({ bindingId: "binding-" + agent, agent })),
  };
  const newReport = RunnerAccountCapabilitySchema.parse(JSON.parse(JSON.stringify(oldReport)));
  expect(newReport).toEqual(oldReport);
  expect(newReport.bindings.every(({ agent }) => oldAgents.includes(agent))).toBe(true);
  const { verifier } = context();
  for (const agent of oldAgents) {
    const result = checkRunnerCommand(
      runnerCommandEnvelope({ ...probe, profile: { agent, model: null } }),
      verifier,
    );
    expect(result.ok).toBe(true);
  }
});
