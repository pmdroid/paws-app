import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/acp";
import { REVIEW_COMMAND_RULE } from "../src/closeout-spec";
import type { InferenceRoute } from "../src/runner-protocol";
import type { RunnerJob } from "../src/runner-execution";
import { RUNNER_BIN_DIR, runnerMiseDirectories } from "../src/runner-mise";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const finding = {
  severity: "P1",
  location: "app.txt:1",
  explanation: "wrong constant: the head changed the value.",
  evidence: "app.txt reads two.",
};

async function reviewOnRunner(input: {
  agent: "codex" | "claude";
  events: unknown[];
  base?: string;
  effort?: string;
  brief?: string;
  acceptance?: { hash: string; scenarios: { id: string; text: string }[] };
  firstRound?: boolean;
  oauthToken?: string;
  apiKey?: string;
  requireToken?: boolean;
  failWithToken?: boolean;
  withRuntime?: boolean;
  managed?: boolean;
  route?: InferenceRoute;
}) {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-review-"));
  roots.push(root);
  const source = join(root, "source");
  const home = join(root, "home");
  const workRoot = join(root, "work");
  const outputDirectory = join(root, "output");
  for (const path of [source, home, workRoot, outputDirectory])
    mkdirSync(path, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "app.txt"), "one\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "base"], { env });
  const base = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  writeFileSync(join(source, "app.txt"), "two\n");
  await git(["-C", source, "commit", "-am", "head"], { env });
  const head = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const accountHome = signInRunnerAccount(home, input.agent);
  if (input.apiKey) {
    mkdirSync(join(accountHome, ".paws"), { recursive: true });
    writeFileSync(
      join(accountHome, ".paws/api-key.json"),
      JSON.stringify({
        kind: "api_key",
        agent: input.agent,
        key: input.apiKey,
        provider: input.route?.provider,
      }),
    );
  }
  if (input.oauthToken !== undefined)
    writeFileSync(
      join(accountHome, ".claude/paws-oauth.json"),
      input.oauthToken.startsWith("sk-ant-")
        ? JSON.stringify({ kind: "oauth_token", token: input.oauthToken, createdAt: 1 })
        : input.oauthToken,
    );
  const record = join(root, "record.json");
  const cli = join(root, input.agent);
  const mise = join(root, "mise");
  const runtime = join(runnerMiseDirectories(home).dataDir, "installs", "bun", "1.4.4");
  if (input.withRuntime) {
    mkdirSync(join(runtime, "bin"), { recursive: true });
    writeFileSync(join(runtime, "bin", "bun"), "#!/bin/sh\n", { mode: 0o700 });
    writeFileSync(
      mise,
      `#!/bin/sh
case "$1" in
  install) exit 0 ;;
  where) printf '%s\\n' "$MISE_DATA_DIR/installs/bun/1.4.4" ;;
  bin-paths) printf '%s\\n' "$MISE_DATA_DIR/installs/bun/1.4.4/bin" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
  }
  writeFileSync(
    cli,
    `#!${process.execPath}\n` +
      `const { execSync, execFileSync } = require("node:child_process");\n` +
      `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({\n` +
      `  argv: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME,\n` +
      `  codexHome: process.env.CODEX_HOME, token: process.env.CLAUDE_CODE_OAUTH_TOKEN,\n` +
      `  head: execSync("git rev-parse HEAD", { encoding: "utf8" }).trim(),\n` +
      (input.route
        ? `  routedKey: !!process.env.OPENAI_API_KEY, provider:process.env.MODEL_PROVIDER, config: require("node:fs").readFileSync(process.env.CODEX_HOME+"/config.toml","utf8"),\n`
        : "") +
      (input.withRuntime
        ? `  path: process.env.PATH,
  runtimePath: process.env.PAWS_RUNTIME_PATH,
  bunInBash: execFileSync("bash", ["--noprofile", "--norc", "-lc", "command -v bun"], { encoding: "utf8" }).trim(),
  bunInSh: execFileSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).trim(),
`
        : "") +
      `}));\n` +
      (input.failWithToken
        ? `require("node:fs").unlinkSync(process.env.HOME + "/.claude/paws-oauth.json");
        const token = "sk-ant-oat01-synthetic-replacement";
        require("node:fs").writeFileSync(process.env.HOME + "/.claude/paws-oauth.json", JSON.stringify({ kind: "oauth_token",token }));
        console.error("provider failure " + process.env.CLAUDE_CODE_OAUTH_TOKEN + "x".repeat(455) + token);
        process.exit(1);
        `
        : "") +
      (input.requireToken
        ? `if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {\n` +
          `  console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }));\n` +
          `  process.exit(1);\n` +
          `}\n`
        : "") +
      `for (const event of ${JSON.stringify(input.events)}) console.log(JSON.stringify(event));\n`,
  );
  chmodSync(cli, 0o755);
  const job: RunnerJob = {
    executionId: "01J00000000000000000000009",
    ...(input.managed ? { managedSignIn: true as const } : {}),
    command: {
      type: "review",
      id: "review-cmd",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      account: { ...RUNNER_ACCOUNT, route: input.route },
      generation: 1,
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
      profile: {
        agent: input.agent,
        model: input.route?.model ?? "review-model",
        ...(input.effort ? { effort: input.effort } : {}),
      },
      repository: { id: "acme/repo", baseSha: head },
      prompt: "Review the change with the agent's review command.",
      ...(input.withRuntime ? { runtimes: [{ tool: "bun", version: "1.4.4" }] } : {}),
      reviewCommand: {
        base: input.base ?? base,
        acceptance: input.acceptance,
        ...(input.brief ? { brief: input.brief } : {}),
        ...(input.firstRound
          ? {
              earlier: [
                {
                  severity: "P1" as const,
                  location: finding.location,
                  explanation: finding.explanation,
                  head: base,
                  status: "open" as const,
                },
              ],
            }
          : {}),
      },
    },
  };
  const result = await executeRunnerCommand({
    job,
    repositoryBundle,
    outputDirectory,
    workRoot,
    home,
    launch: { command: "/forbidden-acp-agent", env: { PATH: `${RUNNER_BIN_DIR}:/usr/bin:/bin` } },
    ...(input.withRuntime ? { mise: { path: mise } } : {}),
    providerCli: () => cli,
  });
  const ran = (() => {
    try {
      return JSON.parse(readFileSync(record, "utf8")) as {
        argv: string[];
        routedKey?: boolean;
        provider?: string;
        config?: string;
        cwd: string;
        home: string;
        codexHome: string;
        token?: string;
        head: string;
        path?: string;
        runtimePath?: string;
        bunInBash?: string;
        bunInSh?: string;
      };
    } catch {
      return undefined;
    }
  })();
  return {
    result,
    ran,
    base,
    head,
    home,
    accountHome,
    runtime,
    worktree: join(workRoot, job.executionId),
  };
}

test("a Codex review finds pinned bun in login and non-login shells", async () => {
  const { result, ran, runtime } = await reviewOnRunner({
    agent: "codex",
    withRuntime: true,
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { type: "agent_message", text: "[]" } },
      { type: "turn.completed" },
    ],
  });
  expect(result.run.stopReason).toBe("end_turn");
  expect(result.run.usage).toBeUndefined();
  expect(ran?.path?.split(":")[0]).toBe(join(runtime, "bin"));
  expect(ran?.path?.split(":")).not.toContain(RUNNER_BIN_DIR);
  expect(ran?.runtimePath).toBe(join(runtime, "bin"));
  expect(ran?.bunInBash).toBe(join(runtime, "bin", "bun"));
  expect(ran?.bunInSh).toBe(ran?.bunInBash);
}, 20_000);

test("a Codex review command runs codex exec review of base..head in the run's checkout at head", async () => {
  const { result, ran, base, head, accountHome, worktree } = await reviewOnRunner({
    agent: "codex",
    apiKey: "severity",
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify([finding]) } },
      {
        type: "turn.completed",
        usage: {
          input_tokens: 100,
          cached_input_tokens: 64,
          output_tokens: 16,
          reasoning_output_tokens: 8,
        },
      },
    ],
  });
  expect(ran?.argv.slice(0, 5)).toEqual(["exec", "review", "--model", "review-model", "--json"]);
  expect(ran?.argv.at(-1)).toContain(`git diff ${base}..${head}`);
  expect(ran?.argv.at(-1)).toEndWith(`# Review rule\n${REVIEW_COMMAND_RULE}`);
  expect(ran?.argv).not.toContain("--output-schema");
  expect(ran?.argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  expect(ran?.cwd).toBe(worktree);
  expect(ran?.head).toBe(head);
  expect(ran?.home).toBe(accountHome);
  expect(ran?.codexHome).toBe(join(accountHome, ".codex"));
  expect(result.run).toMatchObject({
    role: "reviewer",
    stopReason: "end_turn",
    sessionId: "thread-1",
    identity: { session: "thread-1", model: "review-model", provider: "openai" },
  });
  expect(JSON.parse(result.reviewText!)).toEqual({ findings: [finding] });
  expect(result.run.usage).toEqual({
    tokens: { input: 36, cachedRead: 64, output: 16, thought: 8, total: 116 },
    sessionId: "thread-1",
  });
  expect(result.candidateSha).toBeUndefined();
}, 20_000);

test("a Codex review command runs at the run profile's effort", async () => {
  const { ran } = await reviewOnRunner({
    agent: "codex",
    effort: "high",
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { type: "agent_message", text: "[]" } },
      { type: "turn.completed" },
    ],
  });
  expect(ran?.argv.slice(4, 6)).toEqual(["-c", "model_reasoning_effort=high"]);
}, 20_000);

test("a Claude review command runs /code-review at the profile's level with five findings", async () => {
  const { result, ran, base, head } = await reviewOnRunner({
    agent: "claude",
    apiKey: "result",
    effort: "low",
    events: [
      { type: "system", subtype: "init", session_id: "session-1", model: "claude-review" },
      {
        type: "result",
        session_id: "session-1",
        structured_output: [],
        usage: {
          input_tokens: 8,
          cache_read_input_tokens: 32,
          cache_creation_input_tokens: 0,
          output_tokens: 4,
        },
        total_cost_usd: 0.0125,
      },
    ],
  });
  expect(ran?.argv.slice(0, 2)).toEqual(["-p", "--permission-mode"]);
  expect(ran?.argv[2]).toBe("plan");
  expect(ran?.argv.at(-1)).toBe(`/code-review low --max-findings 5 ${base}..${head}`);
  expect(result.run).toMatchObject({
    stopReason: "end_turn",
  });
  expect(result.run.identity).toEqual({
    session: "session-1",
    model: "claude-review",
    provider: "anthropic",
  });
  expect(JSON.parse(result.reviewText!)).toEqual({ findings: [] });
  expect(result.run.usage).toEqual({
    tokens: { input: 8, cachedRead: 32, cachedWrite: 0, output: 4, total: 44 },
    cost: { amount: 0.0125, currency: "USD" },
    sessionId: "session-1",
  });
}, 20_000);

test("a review command whose final message never parses fails the review with the reason", async () => {
  const { result } = await reviewOnRunner({
    agent: "codex",
    events: [
      { type: "item.completed", item: { type: "agent_message", text: "Looks good." } },
      { type: "turn.completed" },
    ],
  });
  expect(result.run.stopReason).toBe("error");
  expect(result.run.errorMessage).toContain("no session to re-ask");
  expect(result.reviewText).toBeUndefined();
}, 20_000);

test("a review base missing from the checkout fails before the CLI starts", async () => {
  const { result, ran } = await reviewOnRunner({
    agent: "codex",
    events: [],
    base: "f".repeat(40),
  });
  expect(ran).toBeUndefined();
  expect(result.run.stopReason).toBe("error");
  expect(result.run.errorMessage).toBe(
    `The review base ${"f".repeat(40)} is not in the run's checkout`,
  );
}, 20_000);

test("a second-round Codex review receives the brief, the rule and the first round's findings", async () => {
  const brief = "Issue: PAS-1 Clear the fence when the item resumes.";
  const { result, ran, base, head } = await reviewOnRunner({
    agent: "codex",
    brief,
    firstRound: true,
    events: [
      { type: "thread.started", thread_id: "thread-2" },
      { type: "item.completed", item: { type: "agent_message", text: "[]" } },
      { type: "turn.completed" },
    ],
  });
  expect(ran?.argv).not.toContain("--base");
  const prompt = ran!.argv.at(-1)!;
  expect(prompt).toContain(`git diff ${base}..${head}`);
  expect(prompt).toContain(`# Issue brief\n${brief}`);
  expect(prompt).toContain(REVIEW_COMMAND_RULE);
  expect(prompt).toContain("# Earlier findings");
  expect(prompt).toContain(
    `- open, P1 at app.txt:1 (head ${base.slice(0, 12)}): wrong constant: the head changed the value.`,
  );
  expect(result.run.stopReason).toBe("end_turn");
  expect(JSON.parse(result.reviewText!)).toEqual({ findings: [] });
}, 20_000);

test("a second-round Claude review appends the first round's findings to its system prompt", async () => {
  const { ran, base } = await reviewOnRunner({
    agent: "claude",
    brief: "Issue: PAS-1",
    firstRound: true,
    events: [{ type: "result", session_id: "session-2", structured_output: [] }],
  });
  const appended = ran!.argv[ran!.argv.indexOf("--append-system-prompt") + 1]!;
  expect(appended).toStartWith("# Issue brief\nIssue: PAS-1\n\n# Review rule\n");
  expect(appended).toContain(`- open, P1 at app.txt:1 (head ${base.slice(0, 12)})`);
}, 20_000);

test("a Claude review on a central account with a setup token runs signed in with that token", async () => {
  const { result, ran, home } = await reviewOnRunner({
    agent: "claude",
    oauthToken: "sk-ant-oat01-fixture",
    requireToken: true,
    events: [{ type: "result", session_id: "session-3", structured_output: [] }],
  });
  expect(ran?.home).toBe(join(home, ".paws-accounts", "01J00000000000000000000002"));
  expect(ran?.token).toBe("sk-ant-oat01-fixture");
  expect(result.run).toMatchObject({ stopReason: "end_turn", authRequired: false });
  expect(JSON.parse(result.reviewText!)).toEqual({ findings: [] });
}, 20_000);

test("a Claude review with a corrupt token file names the file and reports that it needs sign-in", async () => {
  const { result, ran } = await reviewOnRunner({
    agent: "claude",
    oauthToken: '{"kind":"oauth_tok',
    requireToken: true,
    events: [],
  });
  expect(ran).toBeUndefined();
  expect(result.run).toMatchObject({ stopReason: "error", authRequired: true });
  expect(result.run.errorMessage).toContain(".claude/paws-oauth.json is unreadable");
  expect(result.run.errorMessage).toBe("The account's .claude/paws-oauth.json is unreadable");
}, 20_000);

test("a review failure scrubs the launch token before shortening stderr", async () => {
  const { result } = await reviewOnRunner({
    agent: "claude",
    oauthToken: "sk-ant-oat01-synthetic-removed",
    failWithToken: true,
    events: [],
  });
  expect(result.run.stopReason).toBe("error");
  expect(result.run.errorMessage).toContain("provider failure");
  expect(result.run.errorMessage).toContain("[redacted]");
  expect(JSON.stringify(result)).not.toContain("sk-ant-oat");
});

test("a managed native Codex review uses a private turn home", async () => {
  const { ran, accountHome } = await reviewOnRunner({
    agent: "codex",
    managed: true,
    apiKey: "example-key",
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "turn.completed", usage: {} },
    ],
  });
  expect(ran?.home).toBe(accountHome);
  expect(ran?.codexHome).toContain("/.paws-codex-");
});

test("a managed Codex review with a provider key uses the selected model and isolated provider", async () => {
  const route = {
    accountId: RUNNER_ACCOUNT.accountId,
    provider: "acme",
    protocol: "openai-responses",
    baseUrl: "https://acme.example/v1",
    agent: "codex",
    revision: 1,
    model: "example/one:free",
  } as const;
  const apiKey = "synthetic-review-key";
  const { ran, result, accountHome } = await reviewOnRunner({
    agent: "codex",
    managed: true,
    route,
    apiKey,
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { type: "agent_message", text: "[]" } },
      { type: "turn.completed" },
    ],
  });
  expect(result.run).toMatchObject({
    stopReason: "end_turn",
    identity: { session: "thread-1", provider: "acme", model: route.model },
  });
  expect(ran?.argv.slice(0, 4)).toEqual(["exec", "review", "--model", route.model]);
  expect(ran?.codexHome).not.toBe(join(accountHome, ".codex"));
  expect(ran?.routedKey).toBe(true);
  expect(ran?.provider).toBe("paws");
  expect(Bun.TOML.parse(ran!.config!)).toMatchObject({
    model_provider: "paws",
    review_model: route.model,
    model: route.model,
  });
  expect(JSON.stringify({ ran, result })).not.toContain(apiKey);
}, 20_000);

test("a runner passes frozen issue points to the reviewer and redacts the answer", async () => {
  const acceptance = {
    hash: "c".repeat(64),
    scenarios: [{ id: "scenario-1", text: "Retry a busy server" }],
  };
  const report = {
    findings: [finding],
    issueMatch: {
      hash: acceptance.hash,
      points: [
        {
          id: "scenario-1",
          verdict: "met",
          proof: "src/app.ts:8",
          reason: "Retry used synthetic-token-4922",
        },
      ],
      notChecked: 0,
      notAskedFor: [{ location: "src/app.ts:10", what: "Also changed synthetic-token-4922" }],
    },
  };
  const { result, ran } = await reviewOnRunner({
    agent: "codex",
    acceptance,
    apiKey: "synthetic-token-4922",
    events: [
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(report) } },
      { type: "turn.completed" },
    ],
  });
  expect(ran?.argv.at(-1)).toContain(JSON.stringify(acceptance));
  expect(result.reviewText).not.toContain("synthetic-token-4922");
  expect(JSON.parse(result.reviewText!)).toEqual(
    JSON.parse(JSON.stringify(report).replaceAll("synthetic-token-4922", "[redacted]")),
  );
}, 20_000);
