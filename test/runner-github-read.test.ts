import { fileSessionFor } from "../src/plugins";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseDocument } from "yaml";
import { git } from "../src/acp";
import type { FakeResult } from "../src/acp/testing/script";
import { publishRunnerJob, type RunnerJob } from "../src/runner-execution";
import {
  publishRunnerAnswer,
  readRunnerAnswer,
  removeRunnerGitHubRead,
  runnerGitHubReadId,
} from "../src/runner-answers";
import { executeRunnerCommand, writeFileSessionBundle } from "../src/runner-worker";
import { GITHUB_READ_PROMPT } from "../src/acp";
import { redactGitHubTokens, type GitHubReadFailure } from "../src/runner-protocol";
import { openGitHubReadConfig } from "../src/runner-worker/github-read";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";
import { waitFor } from "./wait-for";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TOKEN = `ghs_${"a".repeat(36)}`;
const FRESH = `ghs_${"b".repeat(36)}`;
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "paws-github-read-"));
  roots.push(root);
  return root;
}

function hostsUseToken(path: string, token: string): boolean {
  const document = parseDocument(readFileSync(path, "utf8"));
  const host = ["github.com"];
  const user = document.getIn([...host, "user"]);
  return (
    document.errors.length === 0 &&
    user === "paws" &&
    document.getIn([...host, "git_protocol"]) === "https" &&
    document.getIn([...host, "oauth_token"]) === token &&
    document.getIn([...host, "users", user, "oauth_token"]) === token
  );
}

async function turn(
  githubRead: boolean,
  tokens: Record<number, string> = { 1: TOKEN },
  extra: Record<string, unknown> = {},
  launchEnv: Record<string, string> = {},
  read: { prompt?: string; failures?: GitHubReadFailure[]; confirmMs?: number } = {},
) {
  const root = temporary();
  const source = join(root, "source");
  mkdirSync(source);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "app.txt"), "one");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "initial"], { env });
  const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  chmodSync(repositoryBundle, 0o600);
  const executionId = "01J00000000000000000000001";
  const runId = "01J0000000000000000000RUN1";
  const command: RunnerJob["command"] = {
    id: "cmd",
    runnerId: "runner",
    workspaceId: "workspace",
    runId,
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent: "claude", model: "fixture-model" },
    account: RUNNER_ACCOUNT,
    repository: {
      owner: "acme",
      repo: "monorepo",
      remoteUrl: "https://github.com/acme/monorepo.git",
      baseSha,
    },
    prompt: read.prompt ?? "Implement the request",
    type: "run",
    checkpoint: false,
    ...(githubRead ? { githubRead: true as const } : {}),
  };
  const script = join(root, "script.json");
  writeFileSync(
    script,
    JSON.stringify({
      model: "fixture-model",
      steps: [
        {
          type: "update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `gh auth token printed ${TOKEN}` },
          },
        },
        { type: "end" },
      ],
      ...extra,
    }),
  );
  const outputDirectory = join(root, "output");
  mkdirSync(outputDirectory);
  const workRoot = join(root, "work");
  const home = join(root, "home");
  mkdirSync(home);
  signInRunnerAccount(home, "claude");
  const asked: number[] = [];
  const result = await executeRunnerCommand({
    job: { executionId, command },
    repositoryBundle,
    outputDirectory,
    workRoot,
    home,
    resultsGid: process.getgid!(),
    launch: {
      command: process.execPath,
      args: [fakeAgent, join(root, "trace.json"), script],
      env: launchEnv,
    },
    githubRead(sequence) {
      asked.push(sequence);
      const token = tokens[sequence];
      return token ? { token, expiresAt: Date.now() + 3_600_000 } : null;
    },
    ...(read.failures ? { githubReadFailures: () => read.failures! } : {}),
    ...(read.confirmMs !== undefined ? { githubReadConfirmMs: read.confirmMs } : {}),
  });
  const trace = JSON.parse(readFileSync(join(root, "trace.json"), "utf8")) as FakeResult;
  return {
    result,
    trace,
    asked,
    journal: readFileSync(join(outputDirectory, "events.jsonl"), "utf8"),
    stored: readFileSync(join(outputDirectory, "result.json"), "utf8"),
    transcript: readFileSync(
      join(
        workRoot,
        ".paws",
        "runs",
        readdirSync(join(workRoot, ".paws", "runs"))[0]!,
        "acp.jsonl",
      ),
      "utf8",
    ),
    directory: join(workRoot, `.gh-${runId}`),
  };
}

test("the agent finds the turn's token in gh's config, never in its environment, and the folder goes when the turn ends", async () => {
  const { result, trace, journal, transcript, directory } = await turn(true);
  expect(result.run.stopReason).toBe("end_turn");
  expect(trace.env?.ghConfig).toEqual({
    directory,
    directoryMode: 0o700,
    hostsMode: 0o600,
    hosts: {
      "github.com": {
        git_protocol: "https",
        user: "paws",
        oauth_token: "string",
        users: { paws: { oauth_token: "string" } },
      },
    },
  });
  expect(trace.env?.ghToken).toBe(false);
  expect(trace.env?.githubToken).toBe(false);
  expect(journal).not.toContain(TOKEN);
  expect(journal).toContain("gh auth token printed [redacted]");
  expect(transcript).not.toContain(TOKEN);
  expect(transcript).toContain("gh auth token printed [redacted]");
  expect(existsSync(directory)).toBe(false);
});

test("a turn without a read token gets no GH_CONFIG_DIR, not even an inherited one, and nothing is written", async () => {
  const inherited = join(temporary(), "operator-gh");
  const { trace, asked, directory } = await turn(
    false,
    { 1: TOKEN },
    {},
    { GH_CONFIG_DIR: inherited },
  );
  expect(trace.env?.ghConfig).toBeUndefined();
  expect(asked).toEqual([]);
  expect(existsSync(directory)).toBe(false);
}, 30_000);

test("a token minted after the agent started still reaches gh's config", async () => {
  const directory = join(temporary(), ".gh-run");
  const published: Record<number, string> = {};
  const config = openGitHubReadConfig(
    directory,
    (sequence) => {
      const token = published[sequence];
      return token ? { token, expiresAt: Date.now() + 3_600_000 } : null;
    },
    10,
  );
  expect(config?.directory).toBe(directory);
  expect(readdirSync(directory)).toEqual([]);
  expect(config.tokens()).toEqual([]);
  published[1] = TOKEN;
  const hosts = join(directory, "hosts.yml");
  await waitFor(() => existsSync(hosts));
  expect(hostsUseToken(hosts, TOKEN)).toBe(true);
  config.close();
  expect(existsSync(directory)).toBe(false);
});

test("the newest token replaces both gh credentials atomically after a missed refresh", async () => {
  const directory = join(temporary(), ".gh-run");
  const published: Record<number, string> = { 1: TOKEN };
  const config = openGitHubReadConfig(
    directory,
    (sequence) => {
      const token = published[sequence];
      return token ? { token, expiresAt: Date.now() + 3_600_000 } : null;
    },
    10,
  )!;
  const hosts = join(directory, "hosts.yml");
  expect(hostsUseToken(hosts, TOKEN)).toBe(true);
  const before = statSync(hosts).ino;
  delete published[1];
  published[3] = FRESH;
  await waitFor(() => statSync(hosts).ino !== before, { what: "hosts.yml replacement" });
  expect(hostsUseToken(hosts, FRESH)).toBe(true);
  expect(statSync(hosts).mode & 0o777).toBe(0o600);
  expect(readdirSync(directory)).toEqual(["hosts.yml"]);
  expect(config.tokens().length === 2 && config.tokens().includes(FRESH)).toBe(true);
  config.close();
  expect(existsSync(directory)).toBe(false);
});

test("a restarted worker starts from the newest token the runner kept", async () => {
  const directory = join(temporary(), ".gh-run");
  const config = openGitHubReadConfig(directory, (sequence) =>
    sequence === 3 ? { token: FRESH, expiresAt: Date.now() + 3_600_000 } : null,
  );
  expect(hostsUseToken(join(directory, "hosts.yml"), FRESH)).toBe(true);
  config.close();
});

test("the spool keeps only the newest token, and none once the turn is gone", () => {
  const root = temporary();
  const spool = {
    root: join(root, "spool"),
    runnerUid: process.getuid!(),
    agentGid: process.getgid!(),
  };
  mkdirSync(spool.root);
  chmodSync(spool.root, 0o750);
  const executionId = "01J00000000000000000000009";
  publishRunnerJob(spool, {
    executionId,
    command: {
      id: "check",
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
      type: "login_check",
      agent: "codex",
    },
  });
  const held = () =>
    [1, 2, 3].filter((sequence) =>
      readRunnerAnswer(spool, executionId, runnerGitHubReadId(sequence)),
    );
  for (const sequence of [1, 2, 3]) {
    publishRunnerAnswer(spool, executionId, {
      requestId: runnerGitHubReadId(sequence),
      answer: JSON.stringify({ token: TOKEN, expiresAt: Date.now() + 3_600_000 }),
    });
    removeRunnerGitHubRead(spool, executionId, sequence);
  }
  expect(held()).toEqual([3]);
  removeRunnerGitHubRead(spool, executionId);
  expect(held()).toEqual([]);
});

test("an agent error that carries the token is stored redacted in the worker's result", async () => {
  const { result, stored } = await turn(
    true,
    { 1: TOKEN },
    { modelError: `model refused ${TOKEN}` },
  );
  expect(result.run.errorMessage).toBeDefined();
  expect(stored).not.toContain(TOKEN);
  expect(result.run.errorMessage).toStartWith(
    "Run failed during agent: model refused [redacted]. The turn ran ",
  );
});

test("a session snapshot leaves the token out, even where it straddles a read chunk", async () => {
  const root = temporary();
  const home = join(root, "home");
  const thread = "01a17acb-43ee-7330-b820-362fdbcbc801";
  const day = join(home, ".codex", "sessions", "2026", "10", "27");
  mkdirSync(day, { recursive: true, mode: 0o700 });
  const head = "x".repeat(196_608 - 10) + " ";
  const content = `${head}${TOKEN} and ${FRESH}\n${"é".repeat(5)} tail`;
  writeFileSync(join(day, `rollout-2026-10-27T00-38-23-${thread}.jsonl`), content, { mode: 0o600 });
  const output = join(root, "session.ndjson.gz");
  const fd = openSync(output, "w", 0o600);
  try {
    await writeFileSessionBundle(fileSessionFor("codex")!, {
      cwd: root,
      home,
      sessionId: thread,
      output: fd,
      maxBytes: 64 * 1024 * 1024,
      redact: (text) => redactGitHubTokens(text, [TOKEN]),
    });
  } finally {
    closeSync(fd);
  }
  const entry = JSON.parse(gunzipSync(readFileSync(output)).toString("utf8").trim()) as {
    data: string;
  };
  const restored = Buffer.from(entry.data, "base64").toString("utf8");
  expect(restored).not.toContain(TOKEN);
  expect(restored).not.toContain(FRESH);
  expect(restored).toBe(`${head}[redacted] and [redacted]\n${"é".repeat(5)} tail`);
});

const PROMPT = `Implement the request\n\n${GITHUB_READ_PROMPT}`;
const failures = (journal: string) =>
  journal
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; reason?: string })
    .filter((event) => event.type === "github_read_failed");

test("a rejected read token is reported once per reason, and the prompt leaves out the gh line", async () => {
  const { trace, journal, directory } = await turn(
    true,
    {},
    {},
    {},
    {
      prompt: PROMPT,
      failures: ["format"],
      confirmMs: 600,
    },
  );
  expect(failures(journal)).toEqual([expect.objectContaining({ reason: "format" })]);
  expect(JSON.stringify(trace.prompts)).toContain("Implement the request");
  expect(JSON.stringify(trace.prompts)).not.toContain("`gh` is signed in");
  expect(journal).not.toContain(TOKEN);
  expect(existsSync(directory)).toBe(false);
}, 30_000);

test("a turn whose read token landed keeps the gh line and reports nothing", async () => {
  const { trace, journal } = await turn(
    true,
    { 1: TOKEN },
    {},
    {},
    { prompt: PROMPT, confirmMs: 600 },
  );
  expect(JSON.stringify(trace.prompts)).toContain("`gh` is signed in");
  expect(failures(journal)).toEqual([]);
}, 30_000);

test("a token the worker cannot read or write is reported once per reason, never with the token", async () => {
  const directory = join(temporary(), ".gh-run");
  const reported: string[] = [];
  const config = openGitHubReadConfig(
    directory,
    () => {
      throw new Error("Unreadable credential");
    },
    5,
    64,
    { read: () => ["fetch"], report: (reason) => reported.push(reason) },
  );
  expect(await config.delivered(100)).toBe(false);
  expect(reported).toEqual(["format", "fetch"]);
  expect(JSON.stringify(reported)).not.toContain(TOKEN);
  config.close();
});
