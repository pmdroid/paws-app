import { sessionFor } from "../src/plugins";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { git } from "../src/acp";
import type { FakeResult } from "../src/acp/testing/script";
import type { RunnerJob } from "../src/runner-execution";
import { executeRunnerCommand, writeFileSessionBundle } from "../src/runner-worker";
import { GITHUB_READ_PROMPT } from "../src/acp";
import { redactGitHubTokens } from "../src/runner-protocol";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TOKEN = `ghs_${"a".repeat(36)}`;
const FRESH = `ghs_${"b".repeat(36)}`;
const SOCKET = "/run/paws-runner/agent/turn.gh/api.sock";
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "paws-github-read-"));
  roots.push(root);
  return root;
}

async function turn(
  githubRead: boolean,
  input: {
    socket?: string;
    script?: Record<string, unknown>;
    launchEnv?: Record<string, string>;
  } = {},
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
    repository: { id: "acme/monorepo", baseSha },
    prompt: githubRead ? PROMPT : "Implement the request",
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
      ...input.script,
    }),
  );
  const outputDirectory = join(root, "output");
  mkdirSync(outputDirectory);
  const workRoot = join(root, "work");
  const home = join(root, "home");
  mkdirSync(home);
  signInRunnerAccount(home, "claude");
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
      env: input.launchEnv ?? {},
    },
    codeHostSocket: () => input.socket,
  });
  const trace = JSON.parse(readFileSync(join(root, "trace.json"), "utf8")) as FakeResult;
  return {
    result,
    trace,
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

const PROMPT = `Implement the request\n\n${GITHUB_READ_PROMPT}`;

test("gh's config names the turn's socket and holds no token, and the folder goes when the turn ends", async () => {
  const { result, trace, directory } = await turn(true, { socket: SOCKET });
  expect(result.run.stopReason).toBe("end_turn");
  expect(trace.env?.ghConfig).toEqual({
    directory,
    directoryMode: 0o700,
    hostsMode: 0o600,
    hosts: {
      "github.com": {
        git_protocol: "https",
        user: "paws",
        oauth_token: "paws",
        users: { paws: { oauth_token: "paws" } },
      },
    },
    config: {
      version: "1",
      git_protocol: "https",
      prompt: "disabled",
      http_unix_socket: SOCKET,
    },
  });
  expect(trace.env?.ghToken).toBe(false);
  expect(trace.env?.githubToken).toBe(false);
  expect(JSON.stringify(trace.prompts)).toContain("`gh` can read this task's repository");
  expect(existsSync(directory)).toBe(false);
}, 30_000);

test("a GitHub token that the agent prints is kept out of the journal and the transcript", async () => {
  const { journal, transcript } = await turn(true, { socket: SOCKET });
  for (const stored of [journal, transcript]) {
    expect(stored).not.toContain(TOKEN);
    expect(stored).toContain("gh auth token printed [redacted]");
  }
}, 30_000);

test("a turn whose code host can't be read gets no GH_CONFIG_DIR, not even an inherited one", async () => {
  const GH_CONFIG_DIR = join(temporary(), "operator-gh");
  const { trace, directory } = await turn(false, {
    socket: SOCKET,
    launchEnv: { GH_CONFIG_DIR },
  });
  expect(trace.env?.ghConfig).toBeUndefined();
  expect(existsSync(directory)).toBe(false);
}, 30_000);

test("a turn whose runner could not open the socket still runs, and its prompt leaves out the gh line", async () => {
  const { result, trace } = await turn(true);
  expect(result.run.stopReason).toBe("end_turn");
  expect(trace.env?.ghConfig).toBeUndefined();
  expect(JSON.stringify(trace.prompts)).toContain("Implement the request");
  expect(JSON.stringify(trace.prompts)).not.toContain("`gh`");
}, 30_000);

test("an agent error that carries the token is stored redacted in the worker's result", async () => {
  const { result, stored } = await turn(true, {
    socket: SOCKET,
    script: { modelError: `model refused ${TOKEN}` },
  });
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
    await writeFileSessionBundle(sessionFor("codex")!, {
      cwd: root,
      home,
      sessionId: thread,
      output: fd,
      maxBytes: 64 * 1024 * 1024,
      redact: (text) => redactGitHubTokens(text),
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
