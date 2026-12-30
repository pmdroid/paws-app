import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { git } from "../src/acp";
import type { FakeResult, FakeScript } from "../src/acp/testing/script";
import { parseFindings } from "../src/loop";
import { runnerAgentCredentials, type RunnerJob } from "../src/runner-execution";
import { ROUTED_TURN_FOLDER } from "../src/runner-protocol";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";
import { waitFor } from "./wait-for";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

async function fixture(agent: "claude" | "codex" | "opencode" = "claude") {
  const root = mkdtempSync(join(tmpdir(), "paws-run-workspace-"));
  roots.push(root);
  const source = join(root, "source");
  const home = join(root, "home");
  const workRoot = join(root, "work");
  for (const path of [source, home]) mkdirSync(path, { recursive: true });
  signInRunnerAccount(home, agent);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "original.txt"), "original");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "initial"], { env });
  const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const work = {
    id: "cmd",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "01J0000000000000000000RUN1",
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent, model: "fixture-model" },
    account: RUNNER_ACCOUNT,
    repository: { id: "acme/repo", baseSha },
    prompt: "Implement the request",
  };
  const run = (
    extra: Partial<Extract<RunnerJob["command"], { type: "run" }>> = {},
  ): RunnerJob["command"] => ({
    ...work,
    type: "run",
    checkpoint: false,
    ...extra,
  });
  const review = (): RunnerJob["command"] => ({ ...work, type: "review" });
  const helper = (): RunnerJob["command"] => ({
    type: "helper",
    id: work.id,
    runnerId: work.runnerId,
    workspaceId: work.workspaceId,
    issuedAt: work.expiresAt - 60_000,
    expiresAt: work.expiresAt,
    sessionId: "session",
    sessionGeneration: 1,
    purpose: "classify",
    profile: work.profile,
    account: work.account,
    prompt: "Classify the request",
  });
  async function execute(
    executionId: string,
    command: RunnerJob["command"],
    script: FakeScript = { steps: [{ type: "end" }] },
    answer?: Parameters<typeof executeRunnerCommand>[0]["answer"],
  ) {
    writeFileSync(
      join(root, `${executionId}.json`),
      JSON.stringify({ model: "fixture-model", ...script }),
    );
    const result = await executeRunnerCommand({
      job: {
        executionId,
        command,
        ...(command.type === "run" && command.account?.route
          ? { managedSignIn: true as const }
          : {}),
      },
      ...("repository" in command && command.repository ? { repositoryBundle } : {}),
      outputDirectory: join(root, "output", executionId),
      workRoot,
      home,
      answer,
      launch: {
        command: process.execPath,
        args: [
          "--no-env-file",
          fakeAgent,
          join(root, `${executionId}-trace.json`),
          join(root, `${executionId}.json`),
        ],
      },
    });
    const trace = JSON.parse(
      readFileSync(join(root, `${executionId}-trace.json`), "utf8"),
    ) as FakeResult;
    return { result, trace };
  }
  function output(executionId: string): string {
    const directory = join(root, "output", executionId);
    mkdirSync(directory, { recursive: true });
    return directory;
  }
  return { root, home, workRoot, run, review, helper, execute, output, runId: work.runId };
}

const FIRST = "01J00000000000000000000001";
const SECOND = "01J00000000000000000000002";

test("three runner workers execute overlapping turns with the same account", async () => {
  const runners = [await fixture(), await fixture(), await fixture()];
  const reached = new Set<number>();
  const release = Promise.withResolvers<void>();
  const turns = runners.map(async (runner, index) => {
    const account = { ...RUNNER_ACCOUNT, bindingId: `01J0000000000000000000001${index}` };
    runnerAgentCredentials(runner.home).write(account, "claude", [
      {
        path: ".paws/api-key.json",
        data: Buffer.from(
          JSON.stringify({ kind: "api_key", agent: "claude", key: "fake-shared-key" }),
        ).toString("base64"),
      },
    ]);
    runner.output(FIRST);
    return runner.execute(
      FIRST,
      runner.run({ account, runnerId: `vm-${index}` }),
      { steps: [{ type: "ask_team", question: "Continue the fixture turn?" }, { type: "end" }] },
      async () => {
        reached.add(index);
        await release.promise;
        return { answer: "Continue" };
      },
    );
  });
  const finished = Promise.all(turns);
  try {
    await Promise.race([waitFor(() => reached.size === runners.length), finished]);
    expect(reached.size).toBe(runners.length);
  } finally {
    release.resolve();
    await Promise.allSettled(turns);
  }
  for (const { result } of await finished)
    expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
}, 30_000);

test("two run commands of one run use the same cwd and replace the earlier checkout", async () => {
  const { workRoot, run, execute, output, runId } = await fixture();
  const checkout = join(workRoot, runId);
  output(FIRST);
  const first = await execute(FIRST, run(), {
    sessionId: "first-session",
    steps: [
      { type: "fs_write", path: join(checkout, "leftover.txt"), content: "from the first command" },
      { type: "end" },
    ],
  });
  expect(first.result.run.stopReason).toBe("end_turn");
  expect(first.trace.sessionCwd).toBe(checkout);
  expect(readFileSync(join(checkout, "leftover.txt"), "utf8")).toBe("from the first command");
  mkdirSync(join(checkout, "locked", "nested"), { recursive: true });
  writeFileSync(join(checkout, "locked", "nested", "file.txt"), "locked");
  chmodSync(join(checkout, "locked", "nested"), 0o500);
  chmodSync(join(checkout, "locked"), 0o500);

  output(SECOND);
  const second = await execute(SECOND, run({ resumeSessionId: "first-session" }), {
    loadSession: true,
    steps: [{ type: "end" }],
  });
  expect(second.result.run.stopReason).toBe("end_turn");
  expect(second.trace.sessionCwd).toBe(checkout);
  expect((second.trace.loaded as { sessionId: string }).sessionId).toBe("first-session");
  expect(JSON.stringify(second.trace.prompts)).toContain(`in a fresh checkout at ${checkout},`);
  expect(existsSync(join(checkout, "leftover.txt"))).toBe(false);
  expect(existsSync(join(checkout, "locked"))).toBe(false);
  expect(readFileSync(join(checkout, "original.txt"), "utf8")).toBe("original");
  expect(existsSync(join(workRoot, FIRST))).toBe(false);
  expect(existsSync(join(workRoot, SECOND))).toBe(false);
});

test("a review keeps its execution checkout path", async () => {
  const { workRoot, review, execute, output } = await fixture();
  output(FIRST);
  const reviewed = await execute(FIRST, review());
  expect(reviewed.trace.sessionCwd).toBe(join(workRoot, FIRST));
});

test("OpenCode review captures reply chunks sent after end_turn", async () => {
  const { review, execute, output } = await fixture("opencode");
  const findings = [
    {
      severity: "P1" as const,
      location: "original.txt:1",
      explanation: "Value changed.",
      evidence: "Diff.",
    },
  ];
  const text = JSON.stringify(findings);
  output(FIRST);
  const { result } = await execute(FIRST, review(), {
    steps: [{ type: "opencode_reply", chunks: [text.slice(0, 20), text.slice(20)] }],
  });
  expect(result.run.stopReason).toBe("end_turn");
  expect(result.reviewText).toBe(text);
  expect(parseFindings(result.reviewText!)).toEqual(findings);
});

test("OpenCode helper captures reply chunks sent after end_turn", async () => {
  const { helper, execute, output } = await fixture("opencode");
  output(FIRST);
  const { result } = await execute(FIRST, helper(), {
    steps: [{ type: "opencode_reply", chunks: ["implement"] }],
  });
  expect(result.run.stopReason).toBe("end_turn");
  expect(result.text).toBe("implement");
});

test.each(["codex", "claude"] as const)(
  "%s review keeps the prompt response as its cutoff",
  async (agent) => {
    const { review, execute, output } = await fixture(agent);
    output(FIRST);
    const { result } = await execute(FIRST, review(), {
      steps: [
        {
          type: "update",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
        },
        {
          type: "end",
          updatesAfterResponse: [
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } },
          ],
        },
      ],
    });
    expect(result.reviewText).toBe("[]");
    expect(parseFindings(result.reviewText!)).toEqual([]);
  },
);

test("Closeout reports a reviewer that returns no text", async () => {
  const { review, execute, output } = await fixture();
  output(FIRST);
  const { result } = await execute(FIRST, review());
  expect(result.reviewText).toBe("");
  expect(() => parseFindings(result.reviewText!)).toThrow("the reviewer returned no text");
});

test("a symlinked leftover run checkout is refused before checkout", async () => {
  const { root, workRoot, run, execute, output, runId } = await fixture();
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "keep.txt"), "keep");
  mkdirSync(workRoot, { mode: 0o700 });
  symlinkSync(elsewhere, join(workRoot, runId));
  output(FIRST);
  await expect(execute(FIRST, run())).rejects.toThrow("Unsafe runner workspace");
  expect(readFileSync(join(elsewhere, "keep.txt"), "utf8")).toBe("keep");
  expect(existsSync(join(root, `${FIRST}-trace.json`))).toBe(false);
});

function routedAccount(home: string, agent: "claude" | "codex" | "opencode") {
  const route = {
    provider: "acme",
    protocol: agent === "claude" ? "anthropic-messages" : "openai-responses",
    baseUrl: "https://acme.example/api",
    accountId: RUNNER_ACCOUNT.accountId,
    revision: 2,
    model: "example/one:free",
    agent,
  } as const;
  const account = { ...RUNNER_ACCOUNT, route };
  const key = "synthetic-routed-account-key";
  runnerAgentCredentials(home).write(account, agent, [
    {
      path: ".paws/api-key.json",
      data: Buffer.from(
        JSON.stringify({ kind: "api_key", agent, key, provider: route.provider }),
      ).toString("base64"),
    },
  ]);
  return { account, route, key };
}

const isKeyFolder = (path: string | Buffer) =>
  basename(String(path)).startsWith(ROUTED_TURN_FOLDER);

for (const agent of ["claude", "codex", "opencode"] as const)
  test(
    "a managed " + agent + " implementation keeps its provider route through checkout and ACP",
    async () => {
      const runner = await fixture(agent);
      const { account, route, key } = routedAccount(runner.home, agent);
      runner.output(FIRST);
      const { result, trace } = await runner.execute(
        FIRST,
        runner.run({ account, profile: { agent, model: route.model } }),
        {
          model: "native-alias",
          models: ["native-alias", `paws/${route.model}`],
          sessionId: "routed",
          inspectRoute: true,
          steps: [
            {
              type: "update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "prefix " + key },
              },
            },
            { type: "end" },
          ],
        },
      );
      expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
      expect(result.run.identity).toMatchObject({ provider: "acme", model: route.model });
      expect(trace.route).toMatchObject({
        claude: agent === "claude",
        codex: agent === "codex",
        oauth: false,
      });
      if (agent === "opencode")
        expect(trace.modelSelection).toMatchObject({ value: `paws/${route.model}` });
      else expect(trace.modelSelection).toBeUndefined();
      const events = readFileSync(join(runner.output(FIRST), "events.jsonl"), "utf8");
      expect(events).toContain("prefix ");
      expect(JSON.stringify({ result, trace, events })).not.toContain(key);
      expect(readdirSync(runner.home, { recursive: true }).filter(isKeyFolder)).toEqual([]);
      if (agent !== "opencode") return;

      // Why: The runner removes a key after each turn and gets it again for the next one.
      routedAccount(runner.home, agent);
      runner.output(SECOND);
      const resumed = await runner.execute(
        SECOND,
        runner.run({
          account,
          profile: { agent, model: route.model },
          resumeSessionId: "routed",
        }),
        {
          models: [`paws/${route.model}`],
          sessionId: "routed",
          loadSession: true,
          steps: [{ type: "end" }],
        },
      );
      expect(resumed.result.run.stopReason, resumed.result.run.errorMessage).toBe("end_turn");
      expect(resumed.trace.loaded).toMatchObject({ sessionId: "routed" });
      expect(resumed.result.run.identity).toMatchObject({ provider: "acme", model: route.model });
    },
    20_000,
  );

for (const [provider, amounts, expected] of [
  ["native", [0.18], 0.18],
  ["acme", [0], undefined],
  ["acme", [0.18], undefined],
  ["acme", [0, 0.18], undefined],
  ["acme", [], undefined],
] as const)
  test(`Claude ${provider} session costs ${JSON.stringify(amounts)} yield ${expected ?? "unknown"} with token usage intact`, async () => {
    const runner = await fixture("claude");
    const binding = provider === "acme" ? routedAccount(runner.home, "claude") : undefined;
    const command = binding
      ? runner.run({
          account: binding.account,
          profile: { agent: "claude", model: binding.route.model },
        })
      : runner.run();
    runner.output(FIRST);
    const { result } = await runner.execute(FIRST, command, {
      sessionId: "cost-session",
      steps: [
        ...amounts.map((amount) => ({
          type: "update" as const,
          update: {
            sessionUpdate: "usage_update",
            used: 12,
            size: 1000,
            cost: { amount, currency: "USD" },
          },
        })),
        { type: "end", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      ],
    });
    expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
    expect(result.run.usage).toEqual({
      sessionId: "cost-session",
      tokens: { input: 10, output: 2, total: 12 },
      ...(expected === undefined ? {} : { cost: { amount: expected, currency: "USD" } }),
    });
  }, 20_000);
