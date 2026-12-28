import { expect, mock, test } from "bun:test";
import {
  RunnerCommandSchema,
  RunnerRepositorySchema,
  runnerAccountEchoed,
  runnerCommandAccount,
  RUNNER_LONG_HELPER_PROMPT_BYTES,
  RunnerHelperResultSchema,
  runnerHelperLifetime,
  runnerCommandEnvelope,
  savedRunnerCommand,
  StoredRunnerCommandSchema,
  StoredRunnerResultSchema,
  checkRunnerCommand,
  type RunnerCommand,
  type RunnerAgentRules,
  type RunnerCommandVerifier,
} from "./index";

const common = {
  id: "command-1",
  runnerId: "runner-1",
  workspaceId: "workspace-1",
  issuedAt: 1000,
  expiresAt: 2000,
};
const repository = { id: "acme/project", baseSha: "a".repeat(40) };
const profile = { agent: "claude" as const, model: null };
const run: RunnerCommand = {
  ...common,
  type: "run",
  runId: "run-1",
  itemId: "item-1",
  generation: 2,
  repository,
  profile,
  prompt: "Preserve rows. 雪",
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

function context(overrides: Partial<RunnerCommandVerifier> = {}): RunnerCommandVerifier {
  const claimed = new Set<string>();
  return {
    agentRules: (agent) => RULES.get(agent),
    runnerId: common.runnerId,
    workspaceId: common.workspaceId,
    now: 1500,
    allowedRepositories: ["ACME/PROJECT"],
    claimCommand(id) {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    ...overrides,
  };
}

function sent(command: RunnerCommand = run) {
  return runnerCommandEnvelope(command);
}

/* Why: The message itself can carry any agent. What an agent can't do, the runner refuses. */
function taken(input: unknown): boolean {
  const parsed = RunnerCommandSchema.safeParse(input);
  if (!parsed.success) return false;
  const envelope = { ...sent(parsed.data), credential: { version: 1, files: [] } };
  return checkRunnerCommand(envelope, context()).ok;
}

const route = {
  provider: "acme",
  protocol: "openai-responses",
  baseUrl: "https://acme.example/v1",
  agent: "codex",
  accountId: "account-ada",
  model: "recursive/flint-v1.1:free",
  revision: 7,
} as const;
const account = { accountId: route.accountId, bindingId: "binding-ada", route };
const routed = {
  ...run,
  account,
  profile: { agent: route.agent, model: route.model },
};
const routedReview = {
  ...routed,
  type: "review",
  reviewCommand: { base: "b".repeat(40) },
} as const;

test("routed commands require a delivered sign-in and results echo the pin", () => {
  const claimCommand = mock(() => true);
  const verifier = context({ claimCommand, accountBindings: new Set([account.bindingId]) });
  const envelope = sent(routed);
  for (const credential of [undefined, { version: 1 }, { version: 0, files: [] }]) {
    expect(checkRunnerCommand({ ...envelope, credential }, verifier)).toEqual({
      ok: false,
      reason: "account_unavailable",
    });
  }
  expect(claimCommand).not.toHaveBeenCalled();
  const turn = { ...envelope, credential: { version: 1, files: [] } };
  expect(checkRunnerCommand(turn, verifier)).toEqual({
    ok: true,
    command: routed,
  });
  expect(runnerAccountEchoed(routed, { account: structuredClone(account) })).toBe(true);
  for (const changed of [undefined, { ...route, revision: 8 }, { ...route, model: "other/x:free" }])
    expect(runnerAccountEchoed(routed, { account: { ...account, route: changed } })).toBe(false);
});

test("Claude and Codex take a route only for fresh turns, and OpenCode for any run or review", () => {
  const claude = {
    ...routed,
    account: {
      ...account,
      route: { ...route, agent: "claude", protocol: "anthropic-messages" },
    },
    profile: { agent: "claude", model: route.model },
  } as const;
  const provider = {
    providerId: "codex",
    runnerIntegrationId: "plugin",
    implementationVersion: "1.0.0",
    settingsSnapshotId: "e".repeat(64),
  };
  const native = { accountId: account.accountId, bindingId: account.bindingId };
  // Invariant: Only another plugin's agent names its provider. Claude, Codex and OpenCode never do.
  const own = { ...routed, account: native };
  expect(taken(own)).toBe(true);
  expect(taken({ ...own, provider })).toBe(false);
  const sample = { ...own, profile: { agent: "sample-agent", model: null } };
  const launch = { ...provider, providerId: "sample-agent" };
  expect(RunnerCommandSchema.safeParse({ ...sample, provider: launch }).success).toBe(true);
  const openCode = {
    ...routed,
    account: { ...account, route: { ...route, agent: "opencode", protocol: "openai-chat" } },
    profile: { agent: "opencode", model: route.model },
  } as const;
  const hook = {
    id: "shell",
    event: "stop",
    matcher: null,
    command: "true",
    timeoutSeconds: 1,
    agents: ["codex"],
    skill: null,
  };
  for (const command of [
    claude,
    routed,
    routedReview,
    openCode,
    { ...openCode, hooks: [hook], resumeSessionId: "native" },
    { ...openCode, type: "review" },
  ]) {
    expect(RunnerCommandSchema.parse(command) as unknown).toEqual(command);
    expect(taken(command)).toBe(true);
  }
  for (const command of [
    { ...routed, profile: { ...routed.profile, effort: "high" } },
    { ...routed, profile: { ...routed.profile, model: null } },
    { ...routed, profile: { ...routed.profile, model: "other/model:free" } },
    { ...routed, profile: claude.profile },
    { ...routed, account: { ...account, accountId: "other" } },
    { ...routed, hooks: [hook] },
    { ...routed, resumeSessionId: "native" },
    { ...routed, provider },
    { ...routedReview, version: "1.0.0" },
    { ...openCode, profile: { ...openCode.profile, effort: "high" } },
    { ...openCode, type: "review", reviewCommand: routedReview.reviewCommand },
    { ...claude, type: "review", reviewCommand: routedReview.reviewCommand },
    { ...routedReview, reviewCommand: undefined },
    { ...common, type: "probe", account, profile: routed.profile },
    { ...common, type: "login_check", account, agent: route.agent },
  ])
    expect(taken(command)).toBe(false);
});

test("a route names one model and one plain https address", () => {
  expect(taken(routed)).toBe(true);
  for (const patch of [
    { method: "api-key" },
    { provider: "Acme" },
    { provider: "acme/other" },
    { protocol: "openai-chat" },
    ...[
      "http://acme.example/v1",
      "https://someone@acme.example/v1",
      "https://someone:secret@acme.example/v1",
      "https://acme.example/v1?to=other",
      "https://acme.example/v1#other",
      "https://acme.example/v1/",
      "https://acme.example/v1 ",
      "HTTPS://acme.example/v1",
      "acme.example/v1",
    ].map((baseUrl) => ({ baseUrl })),
    { revision: 0 },
    { revision: 1.5 },
    ...["", "vendor/model name", 'x/y"\n', "m".repeat(201)].map((model) => ({ model })),
  ]) {
    const invalid = { ...route, ...patch };
    expect(
      taken({
        ...routed,
        profile: { ...routed.profile, model: invalid.model },
        account: { ...account, route: invalid },
      }),
    ).toBe(false);
  }
});

const checks = {
  ...common,
  type: "checks",
  runId: run.runId,
  itemId: run.itemId,
  generation: run.generation,
  repository,
  closeoutRulesFirst: true,
  rulecheckMode: "enforce",
  fromCi: ["later"],
  carried: ["lint"],
} satisfies RunnerCommand;

test("checks are accountless and their repository must be allowed", () => {
  expect(runnerCommandAccount(RunnerCommandSchema.parse(checks))).toBeNull();
  expect(checkRunnerCommand(sent(checks), context({ allowedRepositories: [] }))).toEqual({
    ok: false,
    reason: "repository_denied",
    repository: "acme/project",
  });
  for (const field of [
    "profile",
    "account",
    "prompt",
    "inputFiles",
    "hooks",
    "skillsInputId",
    "checkpoint",
    "githubRead",
    "ciRerun",
    "livePreview",
    "policy",
    "checks",
  ]) {
    expect(RunnerCommandSchema.safeParse({ ...checks, [field]: true }).success).toBe(false);
  }
});

test.each<RunnerCommand>([
  run,
  { ...run, closeoutChecks: "full" },
  { ...run, closeoutStopLimits: { refusals: 1, unavailable: 5 } },
  checks,
  { ...run, type: "review" },
  {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 900_000,
    sessionId: "session",
    sessionGeneration: 2,
    purpose: "consult",
    profile,
    prompt: "What would you change in this plan?",
    repositories: ["acme/project"],
  },
  {
    ...common,
    type: "rebase",
    itemId: "item-1",
    repository: repository.id,
    head: repository.baseSha,
    main: "b".repeat(40),
    branch: "paws/item",
    bot: { login: "paws[bot]", name: "Paws", email: "1+paws[bot]@users.noreply.github.com" },
  },
  {
    ...run,
    type: "review",
    profile: { agent: "codex", model: "gpt-5.5" },
    reviewCommand: { base: "b".repeat(40) },
  },
  { ...common, type: "probe", profile },
  {
    ...common,
    type: "helper",
    sessionId: "session",
    sessionGeneration: 2,
    purpose: "classify",
    profile,
    prompt: "Classify this request",
  },
  { ...common, type: "login_check", agent: "codex" },
  { ...common, type: "cancel", runId: "run-1", generation: 2 },
  { ...common, type: "upgrade", version: "1.2.3", sha256: "b".repeat(64) },
])("signed $type commands verify with their complete typed payload", (command) => {
  expect(checkRunnerCommand(sent(command), context())).toEqual({ ok: true, command });
});

test.each(["policy", "rulecheck"])(
  "a signed run with closeoutChecks %s is rejected before admission",
  (closeoutChecks) => {
    const envelope = { payload: { ...run, closeoutChecks } };
    const claimCommand = mock(() => true);
    expect(checkRunnerCommand(envelope, context({ claimCommand }))).toEqual({
      ok: false,
      reason: "unsupported_closeout_checks",
    });
    expect(claimCommand).not.toHaveBeenCalled();
  },
);

test("signed bot-only commit policies preserve an explicit absent credit", () => {
  const commitPolicy = {
    bot: { login: "paws", name: "Paws", email: "paws@paws.invalid" },
    credit: null,
  };
  const command = { ...run, commitPolicy };
  expect(checkRunnerCommand(sent(command), context())).toEqual({ ok: true, command });
  expect(
    RunnerCommandSchema.safeParse({
      ...command,
      commitPolicy: { ...commitPolicy, credit: undefined },
    }).success,
  ).toBe(false);
  expect(
    RunnerCommandSchema.safeParse({
      ...command,
      commitPolicy: { ...commitPolicy, credit: {} },
    }).success,
  ).toBe(false);
  expect(
    RunnerCommandSchema.safeParse({
      ...command,
      commitPolicy: { ...commitPolicy, projectLead: null },
    }).success,
  ).toBe(false);
});

test.each([
  { owner: "acme", repo: "project", remoteUrl: "https://github.com/acme/project.git" },
  { id: "https://github.com/acme/project.git" },
  { id: "local:short" },
])("a command never names a host or another kind of repository: %j", (named) => {
  const command = { ...run, repository: { ...named, baseSha: repository.baseSha } };
  expect(RunnerCommandSchema.safeParse(command).success).toBe(false);
});

test("a local repository travels under its own name", () => {
  const id = "local:01J0000000000000000000ABCD";
  const command = { ...run, repository: { id, baseSha: repository.baseSha } };
  expect(RunnerCommandSchema.safeParse(command).success).toBe(true);
});

test("an envelope is stable across object insertion order and absent optional fields", () => {
  const reordered = {
    ...run,
    repository: { baseSha: repository.baseSha, id: repository.id },
    profile: { model: null, agent: "claude" as const, effort: undefined },
  };
  expect(sent(reordered)).toEqual(sent());
  expect(checkRunnerCommand(sent(reordered), context()).ok).toBe(true);
});

test.each([{ runnerId: "other" }, { workspaceId: "other" }])(
  "identity mismatch rejects a command without burning replay state",
  (identity) => {
    let claims = 0;
    expect(
      checkRunnerCommand(
        sent(),
        context({
          ...identity,
          claimCommand: () => {
            claims++;
            return true;
          },
        }),
      ),
    ).toEqual({ ok: false, reason: "identity_mismatch" });
    expect(claims).toBe(0);
  },
);

test.each([
  { now: 999, reason: "not_yet_valid" },
  { now: 2000, reason: "expired" },
  { now: Number.NaN, reason: "not_yet_valid" },
])("command time bounds reject $reason", ({ now, reason }) => {
  expect(checkRunnerCommand(sent(), context({ now }))).toEqual({ ok: false, reason });
});

test("repositories outside the allowlist are refused", () => {
  expect(checkRunnerCommand(sent(), context({ allowedRepositories: ["acme/another"] }))).toEqual({
    ok: false,
    reason: "repository_denied",
    repository: "acme/project",
  });
});

test("a runner without an allowlist accepts every repository", () => {
  expect(checkRunnerCommand(sent(), context({ allowedRepositories: undefined })).ok).toBe(true);
});

test("atomic replay claims reject duplicate commands and fail closed on storage failure", () => {
  const verifier = context();
  const envelope = sent();
  expect(checkRunnerCommand(envelope, verifier).ok).toBe(true);
  expect(checkRunnerCommand(envelope, verifier)).toEqual({
    ok: false,
    reason: "replayed",
  });
  expect(
    checkRunnerCommand(
      envelope,
      context({
        claimCommand: () => {
          throw new Error("database unavailable");
        },
      }),
    ),
  ).toEqual({ ok: false, reason: "replay_unavailable" });
});

test.each([
  { ...run, token: "fixture" },
  { ...run, argv: ["sh", "-c", "id"] },
  { ...run, repository: { ...repository, credential: "fixture" } },
  { ...run, profile: { ...profile, apiKey: "fixture" } },
  { ...run, type: "exec" },
  { ...run, generation: 1.5 },
  { ...run, expiresAt: common.issuedAt },
])("strict command validation rejects unsupported fields or kinds %#", (command) => {
  expect(RunnerCommandSchema.safeParse(command).success).toBe(false);
});

test.each([
  "https://user:fixture@github.com/acme/project.git",
  "https://github.com/acme/project.git?token=fixture",
  "https://github.com/acme/project.git#main",
  "http://github.com/acme/project.git",
  "https://github.com.evil.example/acme/project.git",
  "https://github.com/other/project.git",
  "/tmp/local-origin.git",
])("repository URL validation rejects %s", (remoteUrl) => {
  expect(RunnerRepositorySchema.safeParse({ ...repository, remoteUrl }).success).toBe(false);
});

test("noncanonical commands, unsupported payloads and unknown envelope keys are refused", () => {
  const envelope = sent();
  const extra = { ...run, profile: { ...profile, effort: undefined, extra: true } };
  expect(checkRunnerCommand({ payload: extra }, context())).toEqual({
    ok: false,
    reason: "invalid_payload",
  });
  expect(checkRunnerCommand({ payload: { type: "exec" } }, context())).toEqual({
    ok: false,
    reason: "invalid_payload",
  });
  for (const invalid of [
    { ...envelope, credential: "fixture" },
    { ...envelope, signature: "fixture" },
    { payload: "fixture" },
    null,
  ])
    expect(checkRunnerCommand(invalid, context())).toEqual({
      ok: false,
      reason: "invalid_envelope",
    });
});

test("a saved envelope is read in the signed form of older releases and in today's", () => {
  const payload = Buffer.from(JSON.stringify(run)).toString("base64url");
  const signedBefore = JSON.stringify({ keyId: "k", payload, signature: "s" });
  expect(savedRunnerCommand(signedBefore)).toEqual(run);
  expect(savedRunnerCommand(JSON.stringify(runnerCommandEnvelope(run)))).toEqual(run);
});

test("a command that is too large is never put in an envelope", () => {
  const prompt = "x".repeat(393_216);
  expect(() => runnerCommandEnvelope({ ...run, prompt })).toThrow();
});

test("helper commands accept only bounded session-owned routing purposes", () => {
  const helper = {
    ...common,
    type: "helper",
    sessionId: "session",
    sessionGeneration: 2,
    purpose: "select_repository",
    profile,
    prompt: "Choose an offered repository",
  };
  expect(RunnerCommandSchema.safeParse(helper).success).toBe(true);
  for (const changed of [
    { purpose: "implement" },
    { repository },
    { runId: "run-1" },
    { argv: ["sh", "-c", "id"] },
    { readOnly: false },
    { expiresAt: helper.issuedAt + 60_001 },
    { sessionGeneration: -1 },
  ])
    expect(RunnerCommandSchema.safeParse({ ...helper, ...changed }).success).toBe(false);
});

test("a conversation helper names the item, its run's checkout and the session to resume", () => {
  const conversation = { itemId: "item-acme", runId: "run-acme", resumeSessionId: "session-acme" };
  const helper = {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 900_000,
    sessionId: "session",
    sessionGeneration: 2,
    purpose: "conversation",
    profile,
    prompt: "What does the acme checkout do?",
    conversation,
  };
  expect(RunnerCommandSchema.safeParse(helper).success).toBe(true);
  for (const refused of [
    { ...helper, conversation: undefined },
    { ...helper, purpose: "classify", expiresAt: common.issuedAt + 60_000 },
    { ...helper, conversation: { ...conversation, resumeSessionId: "../other" } },
    { ...helper, conversation: { ...conversation, readOnly: false } },
    { ...helper, expiresAt: common.issuedAt + 900_001 },
  ])
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
});

test("a review command names a Claude or Codex model and a base other than the checkout head", () => {
  const review = {
    ...run,
    type: "review",
    profile: { agent: "claude", model: "opus" },
    reviewCommand: { base: "b".repeat(40) },
  };
  expect(taken(review)).toBe(true);
  for (const refused of [
    { ...review, profile: { agent: "opencode", model: "opencode/model" } },
    { ...review, profile: { agent: "claude", model: null } },
    { ...review, reviewCommand: { base: repository.baseSha } },
    { ...review, reviewCommand: { base: "main" } },
    { ...review, reviewCommand: { base: "b".repeat(40), prompt: "Also check docs" } },
    { ...review, type: "run" },
  ])
    expect(taken(refused)).toBe(false);
});

test("a review command may carry the issue brief and earlier findings", () => {
  const earlier = {
    severity: "P1",
    location: "src/app.ts:4",
    explanation: "dropped caller",
    head: "c".repeat(40),
    status: "open",
  };
  const review = {
    ...run,
    type: "review",
    profile: { agent: "codex", model: "gpt-5.5" },
    reviewCommand: { base: "b".repeat(40), brief: "Issue: PAS-1", earlier: [earlier] },
  };
  expect(RunnerCommandSchema.safeParse(review).success).toBe(true);
  for (const reviewCommand of [
    { ...review.reviewCommand, brief: "" },
    { ...review.reviewCommand, earlier: [{ ...earlier, severity: "P5" }] },
    { ...review.reviewCommand, earlier: [{ ...earlier, head: "main" }] },
    { ...review.reviewCommand, earlier: [{ ...earlier, evidence: "x" }] },
    { ...review.reviewCommand, earlier: Array.from({ length: 51 }, () => earlier) },
  ])
    expect(RunnerCommandSchema.safeParse({ ...review, reviewCommand }).success).toBe(false);
});

test("a run command carries at most 16 well-formed Paws-defined tools within 32,768 bytes", () => {
  const tool = (name: string, description = "Look up an issue.") => ({
    name,
    description,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  });
  const parses = (tools: unknown) => RunnerCommandSchema.safeParse({ ...run, tools }).success;
  expect(RunnerCommandSchema.parse(run)).toEqual(run);
  expect(parses([tool("linear_issue")])).toBe(true);
  expect(parses(Array.from({ length: 16 }, (_, i) => tool(`tool_${"abcdefghijklmnop"[i]}`)))).toBe(
    true,
  );
  expect(parses(Array.from({ length: 17 }, (_, i) => tool(`tool_${"abcdefghijklmnopq"[i]}`)))).toBe(
    false,
  );
  for (const name of ["Linear", "linear-issue", "1tool", "a".repeat(41), "ask_team", "recall"])
    expect(parses([tool(name)])).toBe(false);
  expect(parses([tool("linear_issue"), tool("linear_issue")])).toBe(false);
  expect(parses([tool("linear_issue", "x".repeat(1025))])).toBe(false);
  expect(parses([{ ...tool("linear_issue"), inputSchema: [] }])).toBe(false);
  expect(parses([{ ...tool("linear_issue"), extra: true }])).toBe(false);
  const wide = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      tool(`tool_${"abcdefghijklmnop"[i]}`, "x".repeat(1024)),
    );
  expect(parses(wide(16).map((t) => ({ ...t, inputSchema: { pad: "y".repeat(1000) } })))).toBe(
    false,
  );
  expect(parses(wide(16))).toBe(true);
});

test("a repository summary helper names one repository and carries no tools or Slack thread", () => {
  const helper = {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 120_000,
    sessionId: "summary-request",
    sessionGeneration: 0,
    purpose: "repository_summary",
    profile,
    prompt: "Summarise this README.",
    summary: { repository: "acme/web" },
  };
  expect(RunnerCommandSchema.safeParse(helper).success).toBe(true);
  for (const refused of [
    { ...helper, summary: undefined },
    { ...helper, summary: { repository: "acme" } },
    { ...helper, summary: { repository: "acme/web/extra" } },
    { ...helper, summary: { repository: "acme/web", token: "secret" } },
    { ...helper, tools: [{ name: "linear_issue", description: "Read.", inputSchema: {} }] },
    {
      ...helper,
      slack: {
        requestId: "summary-request",
        teamId: "T0ACME",
        channelId: "C0GENERAL",
        threadTs: "1795053091.151000",
        memberUserId: "member-ada",
        installGeneration: 0,
      },
    },
    {
      ...helper,
      conversation: { itemId: "item-acme", runId: "run-acme", resumeSessionId: "session-acme" },
    },
    { ...helper, expiresAt: common.issuedAt + 120_001 },
    { ...helper, prompt: "x".repeat(65_537) },
    { ...helper, purpose: "classify", expiresAt: common.issuedAt + 60_000 },
  ])
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
});

test("a probe_distill helper runs under an account and carries no repositories or tools", () => {
  const distill = {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 900_000,
    sessionGeneration: 0,
    sessionId: "probes-distill",
    purpose: "probe_distill",
    profile,
    prompt: "x".repeat(300_000),
    account: { accountId: "account-ada", bindingId: "binding-ada" },
  };
  expect(RunnerCommandSchema.safeParse(distill).success).toBe(true);
  for (const refused of [
    { ...distill, account: undefined },
    { ...distill, expiresAt: common.issuedAt + 900_001 },
    { ...distill, prompt: "x".repeat(393_217) },
    { ...distill, repositories: ["acme/web"] },
    { ...distill, purpose: "probe_write" },
    { ...distill, tools: [{ name: "linear_issue", description: "Read.", inputSchema: {} }] },
  ])
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
});

test("a signed probe_write helper names one repository and its probe path under an account", () => {
  const write: RunnerCommand = {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 900_000,
    sessionGeneration: 0,
    sessionId: "probes-write",
    purpose: "probe_write",
    profile,
    prompt: "x".repeat(300_000),
    account: { accountId: "account-ada", bindingId: "binding-ada" },
    probe: { repository: "acme/web", path: ".agents/probes/no-raw-sql.ts" },
  };
  const bound = { now: 2000, accountBindings: new Set(["binding-ada"]) };
  expect(
    checkRunnerCommand(sent(write), context({ ...bound, allowedRepositories: ["ACME/WEB"] })),
  ).toEqual({ ok: true, command: write });
  expect(checkRunnerCommand(sent(write), context(bound))).toEqual({
    ok: false,
    reason: "repository_denied",
    repository: "acme/web",
  });
  for (const refused of [
    { ...write, account: undefined },
    { ...write, probe: undefined },
    { ...write, expiresAt: common.issuedAt + 900_001 },
    { ...write, repositories: ["acme/web"] },
    { ...write, probe: { repository: "acme/web", path: "src/no-raw-sql.ts" } },
    { ...write, probe: { repository: "acme/web", path: ".agents/probes/../x.ts" } },
    { ...write, probe: { repository: "acme/web", path: ".agents/probes/Rule.ts" } },
    { ...write, purpose: "probe_distill" },
    { ...write, purpose: "repository_summary", summary: { repository: "acme/web" } },
  ])
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
});

test("a probe_write result carries a rules entry that matches the probe entry schema", () => {
  const result = {
    executionId: "01J00000000000000000000001",
    commandId: "command-1",
    role: "implementer" as const,
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    text: "done",
    probe: {
      path: ".agents/probes/no-raw-sql.ts",
      content: Buffer.from("export {};").toString("base64"),
      entry: { paths: ["src/**"], failOn: "P1", onFail: "fix" },
    },
  };
  expect(RunnerHelperResultSchema.safeParse(result).success).toBe(true);
  for (const entry of [
    { failOn: "P9" },
    { paths: [], failOn: "P1" },
    { failOn: "P1", onFail: "ignore" },
    { failOn: "P1", extra: true },
    { exec: [""], failOn: "P1" },
  ])
    expect(
      RunnerHelperResultSchema.safeParse({ ...result, probe: { ...result.probe, entry } }).success,
    ).toBe(false);
  expect(
    RunnerHelperResultSchema.safeParse({
      ...result,
      probe: { ...result.probe, content: "x".repeat(65_540) },
    }).success,
  ).toBe(false);
});

test("run commands parse a Closeout focus with and without since", () => {
  const closeoutFocus = {
    scope: "failed" as const,
    head: "b".repeat(40),
    policyDigest: "digest",
    passed: ["lint"],
  };
  for (const focus of [closeoutFocus, { ...closeoutFocus, since: ["test"] }]) {
    expect(RunnerCommandSchema.parse({ ...run, closeoutFocus: focus })).toEqual({
      ...run,
      closeoutFocus: focus,
    });
  }
  expect(
    RunnerCommandSchema.safeParse({ ...run, closeoutFocus: { ...closeoutFocus, since: [""] } })
      .success,
  ).toBe(false);
});

test("run and checks commands carry a Closeout route and refuse a malformed one", () => {
  const closeoutRoute = {
    name: "config-only",
    paths: ["config/**"],
    maxFiles: 2,
    maxLines: 10,
    highRiskGlobs: ["infra/**"],
  };
  for (const command of [run, checks]) {
    expect(RunnerCommandSchema.parse({ ...command, closeoutRoute })).toEqual({
      ...command,
      closeoutRoute,
    } as RunnerCommand);
    for (const refused of [
      { ...closeoutRoute, extra: true },
      { ...closeoutRoute, review: "none" },
      { ...closeoutRoute, paths: Array.from({ length: 51 }, (_, i) => `p${i}/**`) },
      { ...closeoutRoute, paths: [] },
      { ...closeoutRoute, name: "Config Only" },
      { ...closeoutRoute, maxLines: 2001 },
    ])
      expect(RunnerCommandSchema.safeParse({ ...command, closeoutRoute: refused }).success).toBe(
        false,
      );
  }
});

test("run commands accept optional Closeout skip lists", () => {
  expect(RunnerCommandSchema.parse(run)).toEqual(run);
  const withSkips = { ...run, fromCi: ["test"], carried: ["lint"] };
  expect(RunnerCommandSchema.parse(withSkips)).toEqual(withSkips);
  expect(RunnerCommandSchema.safeParse({ ...run, fromCi: [""] }).success).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...run, carried: "lint" }).success).toBe(false);
});

test("work carries offered tools under the host tool rules, and refuses any other key", () => {
  const review = {
    ...run,
    type: "review",
    tools: [{ name: "consult_agent", description: "Ask another agent.", inputSchema: {} }],
  };
  expect(RunnerCommandSchema.safeParse(review).success).toBe(true);
  expect(RunnerCommandSchema.parse(review)).toEqual(review as RunnerCommand);
  for (const refused of [
    { ...review, offeredTools: review.tools },
    { ...review, tools: [{ name: "ask_team", description: "", inputSchema: {} }] },
    { ...review, tools: [{ name: "Bad Name", description: "", inputSchema: {} }] },
  ]) {
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
    const claimCommand = mock(() => true);
    expect(checkRunnerCommand({ payload: refused }, context({ claimCommand }))).toEqual({
      ok: false,
      reason: "invalid_payload",
    });
    expect(claimCommand).not.toHaveBeenCalled();
  }
});

test("a consult helper reads up to five repositories and carries no tools, conversation or Slack thread", () => {
  const helper = {
    ...common,
    type: "helper",
    expiresAt: common.issuedAt + 900_000,
    sessionId: "session",
    sessionGeneration: 2,
    purpose: "consult",
    profile,
    prompt: "é".repeat(RUNNER_LONG_HELPER_PROMPT_BYTES / 2),
    repositories: ["acme/web", "acme/api"],
  };
  expect(runnerHelperLifetime("consult")).toBe(900_000);
  expect(RunnerCommandSchema.safeParse(helper).success).toBe(true);
  expect(RunnerCommandSchema.safeParse({ ...helper, repositories: undefined }).success).toBe(true);
  for (const refused of [
    { ...helper, tools: [{ name: "linear_issue", description: "Read.", inputSchema: {} }] },
    {
      ...helper,
      conversation: { itemId: "item-acme", runId: "run-acme", resumeSessionId: "session-acme" },
    },
    {
      ...helper,
      slack: {
        requestId: "session",
        teamId: "T0ACME",
        channelId: "C0GENERAL",
        threadTs: "1795053091.151000",
        memberUserId: "member-ada",
        installGeneration: 2,
      },
    },
    { ...helper, summary: { repository: "acme/web" } },
    { ...helper, prompt: "é".repeat(RUNNER_LONG_HELPER_PROMPT_BYTES / 2 + 1) },
    { ...helper, expiresAt: common.issuedAt + 900_001 },
    { ...helper, repositories: ["acme/a", "acme/b", "acme/c", "acme/d", "acme/e", "acme/f"] },
    { ...helper, repositories: ["acme/web", "acme/web"] },
  ])
    expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
});

test("a stored review and its result from before the reviewer fallback was removed still load", () => {
  const { prompt, ...rest } = run as Extract<RunnerCommand, { type: "run" }>;
  const review = { ...rest, type: "review", prompt };
  expect(RunnerCommandSchema.safeParse({ ...review, fallback: true }).success).toBe(false);
  expect(StoredRunnerCommandSchema.parse({ ...review, fallback: true })).toEqual(
    RunnerCommandSchema.parse(review),
  );
  const result = {
    executionId: "01J00000000000000000000009",
    commandId: "command-1",
    role: "reviewer",
    stopReason: "end_turn",
    cancelled: false,
    timedOut: false,
    authRequired: false,
    agentExited: true,
    identity: { session: "s", model: "m", provider: "p" },
  };
  expect(
    StoredRunnerResultSchema.parse({ ...result, identity: { ...result.identity, fallback: true } }),
  ).toEqual(StoredRunnerResultSchema.parse(result));
});
