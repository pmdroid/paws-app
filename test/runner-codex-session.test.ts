import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { publishRunnerAnswer } from "../src/runner-answers";
import { git } from "../src/acp";
import type { FakeResult, FakeScript } from "../src/acp/testing/script";
import {
  codexAccountTurn,
  markRunnerAccountSignedIn,
  runnerAgentCredentials,
  runnerSignInsLeft,
  openRunnerAccountHome,
  runnerAccountBindings,
  publishRunnerJob,
  type RunnerJob,
} from "../src/runner-execution";
import { executeRunnerCommand, runRunnerWorker } from "../src/runner-worker";
import { serverIdentity } from "./local/runner-daemon";
import {
  withoutJournalTime,
  providerAccessFiles,
  providerAccess,
  PROVIDER_ACCESS_FILE,
  accessCredentialExpiry,
  RunnerAgentCredentialFilesSchema,
  openForRunner,
  sealForRunner,
  agentCredentialContext,
  agentCredentialReturnContext,
  type RunnerAgentCredentialFiles,
} from "../src/runner-protocol";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

import { waitFor } from "./wait-for";
const linux = process.platform === "linux" && process.getuid!() !== 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const EXECUTION = "01J00000000000000000000003";
const RUN = "01J0000000000000000000RUN3";
const THREAD = "01a17acb-43ee-7330-b820-362fdbcbc801";
const DAY = "sessions/2026/10/27";
const ROLLOUT = `rollout-2026-10-27T00-38-23-${THREAD}.jsonl`;
const ROLLOUT_PATH = `.codex/${DAY}/${ROLLOUT}`;

type Entry = { path: string; data: string };

function bundleOf(entries: Entry[]): Buffer {
  return gzipSync(
    entries
      .map(
        (entry) =>
          `{"path":${JSON.stringify(entry.path)},"mode":384,"data":"${Buffer.from(entry.data).toString("base64")}"}\n`,
      )
      .join(""),
  );
}

const provider = {
  providerId: "sample-agent",
  runnerIntegrationId: "codex" as const,
  implementationVersion: "0.2.0",
};
async function fixture(pilot = false) {
  const root = mkdtempSync(join(tmpdir(), "paws-codex-session-"));
  roots.push(root);
  const source = join(root, "source");
  const home = join(root, "home");
  const workRoot = join(root, "work");
  const output = join(root, "output", EXECUTION);
  for (const path of [source, home, output]) mkdirSync(path, { recursive: true });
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
  if (pilot) chmodSync(home, 0o700);
  const accountHome = pilot
    ? openRunnerAccountHome(home, RUNNER_ACCOUNT, "codex", { signIn: true, provider })
    : signInRunnerAccount(home, "codex");
  if (pilot) markRunnerAccountSignedIn(accountHome, RUNNER_ACCOUNT, "codex", undefined, provider);
  const codex = join(accountHome, ".codex");
  mkdirSync(codex, { recursive: true, mode: 0o700 });
  const rollout = join(accountHome, ROLLOUT_PATH);
  const sessionBundle = join(root, "session.ndjson.gz");
  function command(restore?: Buffer, resume?: boolean): RunnerJob["command"] {
    return {
      id: "cmd",
      type: "run",
      runnerId: "runner-b",
      workspaceId: "workspace",
      runId: RUN,
      itemId: "item",
      generation: 5,
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
      profile: { agent: pilot ? provider.providerId : "codex", model: "fixture-model" },
      ...(pilot ? { provider: { ...provider, settingsSnapshotId: "a".repeat(64) } } : {}),
      ...(resume ? { resumeSessionId: THREAD } : {}),
      account: RUNNER_ACCOUNT,
      repository: { id: "acme/repo", baseSha },
      prompt: "Implement the request",
      checkpoint: false,
      ...(restore
        ? {
            resumeSessionId: THREAD,
            restoreSession: {
              generation: 4,
              agent: "codex" as const,
              agentVersion: "2.1.1",
              sessionId: THREAD,
              sha256: createHash("sha256").update(restore).digest("hex"),
              sizeBytes: restore.length,
            },
          }
        : {}),
    };
  }
  async function execute(options: {
    restore?: Buffer;
    script?: Partial<FakeScript>;
    certificate?: string;
    preserveStalled?: boolean;
    runAgent?: Parameters<typeof executeRunnerCommand>[0]["runAgent"];
    resume?: boolean;
    signal?: AbortSignal;
  }) {
    writeFileSync(
      join(root, "script.json"),
      JSON.stringify({
        model: "fixture-model",
        sessionId: THREAD,
        loadSession: true,
        loadFile: pilot ? undefined : rollout,
        steps: [{ type: "end" }],
        ...options.script,
      }),
    );
    if (options.restore) writeFileSync(sessionBundle, options.restore);
    const result = await executeRunnerCommand({
      job: {
        executionId: EXECUTION,
        command: command(options.restore, options.resume),
        ...(options.certificate ? { credentials: { certificate: options.certificate } } : {}),
      },
      signal: options.signal,
      preserveStalled: options.preserveStalled,
      runAgent: options.runAgent,
      repositoryBundle,
      ...(options.restore ? { sessionBundle } : {}),
      outputDirectory: output,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [fakeAgent, join(root, "trace.json"), join(root, "script.json")],
      },
    });
    const trace = JSON.parse(readFileSync(join(root, "trace.json"), "utf8")) as FakeResult;
    const events = readFileSync(join(output, "events.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map(
        (line) =>
          withoutJournalTime(JSON.parse(line)) as {
            type: string;
            restored?: boolean;
            reason?: string;
          },
      );
    return {
      result,
      trace,
      events,
      restores: events.filter((event) => event.type === "session_restore"),
    };
  }
  function bundle() {
    return gunzipSync(readFileSync(join(output, "session.ndjson.gz")))
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { path: string; mode: number; data: string });
  }
  function rollouts(): string[] {
    const found: string[] = [];
    const walk = (directory: string, relative: string) => {
      if (!existsSync(directory)) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(directory, entry.name), `${relative}/${entry.name}`);
        else found.push(`${relative}/${entry.name}`);
      }
    };
    walk(join(codex, "sessions"), ".codex/sessions");
    return found.sort();
  }
  return { root, home, codex, rollout, output, baseSha, execute, bundle, rollouts, command };
}

test.skipIf(!linux)(
  "a finished Codex turn bundles exactly the session's rollout and never auth.json",
  async () => {
    const { root, codex, rollout, output, baseSha, execute, bundle } = await fixture();
    // Invariant: Everything in the Codex home that must never leave the runner.
    writeFileSync(join(codex, "auth.json"), '{"tokens":{"access_token":"secret"}}');
    writeFileSync(join(codex, "config.toml"), 'model = "secret-config"\n');
    writeFileSync(join(codex, "session_index.jsonl"), `{"id":"${THREAD}"}\n`);
    writeFileSync(join(codex, "state_5.sqlite"), "secret-state");
    mkdirSync(join(codex, DAY), { recursive: true });
    writeFileSync(
      join(codex, DAY, "rollout-2026-10-27T00-10-00-01a17acb-0000-7000-8000-000000000000.jsonl"),
      "secret-other-rollout",
    );

    const result = await execute({
      script: {
        steps: [
          { type: "write_file", path: rollout, content: '{"type":"session_meta"}\n' },
          { type: "end" },
        ],
      },
    });
    expect(result.result.run.stopReason).toBe("end_turn");
    const lines = bundle();
    expect(lines.map((line) => line.path)).toEqual([ROLLOUT_PATH]);
    expect(Buffer.from(lines[0]!.data, "base64").toString()).toBe('{"type":"session_meta"}\n');
    const bytes = readFileSync(join(output, "session.ndjson.gz"));
    expect(gunzipSync(bytes).includes(Buffer.from("secret"))).toBe(false);
    expect(JSON.parse(readFileSync(join(output, "session.json"), "utf8"))).toEqual({
      agent: "codex",
      sessionId: THREAD,
      workspacePath: join(root, "work", RUN),
      commitSha: baseSha,
      turn: 5,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  },
);

test.skipIf(!linux)("a rollout that is a link is never bundled", async () => {
  const { root, codex, output, execute } = await fixture();
  mkdirSync(join(codex, DAY), { recursive: true });
  writeFileSync(join(root, "elsewhere.jsonl"), "elsewhere");
  symlinkSync(join(root, "elsewhere.jsonl"), join(codex, DAY, ROLLOUT));
  const { result } = await execute({});
  expect(result.run.stopReason).toBe("end_turn");
  expect(existsSync(join(output, "session.ndjson.gz"))).toBe(false);
  expect(existsSync(join(output, "session.json"))).toBe(false);
});

test.skipIf(!linux)("a Codex turn without a rollout leaves no snapshot", async () => {
  const { output, execute } = await fixture();
  const { result } = await execute({});
  expect(result.run.stopReason).toBe("end_turn");
  expect(existsSync(join(output, "session.ndjson.gz"))).toBe(false);
  expect(existsSync(join(output, "session.json"))).toBe(false);
});

test.skipIf(!linux)(
  "a moved Codex run writes the rollout in the same date folder, then loads it",
  async () => {
    const { rollout, execute, rollouts } = await fixture();
    const { result, trace, restores } = await execute({
      restore: bundleOf([{ path: ROLLOUT_PATH, data: '{"type":"session_meta","turn":4}\n' }]),
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.methods).toContain("session/load");
    expect(trace.methods).not.toContain("session/new");
    expect((trace.loaded as { sessionId: string }).sessionId).toBe(THREAD);
    expect(trace.loadedFile).toBe('{"type":"session_meta","turn":4}\n');
    expect(rollouts()).toEqual([ROLLOUT_PATH]);
    expect(statSync(rollout).mode & 0o777).toBe(0o600);
    expect(restores).toEqual([{ type: "session_restore", restored: true }]);
  },
);

test.skipIf(!linux)(
  "a rollout another Codex version can't load is dropped and the run starts anew",
  async () => {
    const { execute, rollouts } = await fixture();
    const { result, trace, restores } = await execute({
      restore: bundleOf([{ path: ROLLOUT_PATH, data: '{"type":"session_meta"}\n' }]),
      script: { loadError: "unsupported rollout format version 9", sessionId: "new-thread" },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.methods.indexOf("session/load")).toBeLessThan(
      trace.methods.indexOf("session/new"),
    );
    expect(rollouts()).toEqual([]);
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "load" }]);
  },
);

test.skipIf(!linux)(
  "an agent without loadSession drops the restored rollout and starts anew",
  async () => {
    const { execute, rollouts } = await fixture();
    const { result, trace, restores } = await execute({
      restore: bundleOf([{ path: ROLLOUT_PATH, data: '{"type":"session_meta"}\n' }]),
      script: { loadSession: false, sessionId: "new-thread" },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.methods).not.toContain("session/load");
    expect(trace.methods).toContain("session/new");
    expect(rollouts()).toEqual([]);
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "load" }]);
  },
);

const ROLLOUT_ENTRY = { path: ROLLOUT_PATH, data: '{"type":"session_meta"}\n' };

// Why: One test per entry, so each restore gets its own time budget.
for (const [name, extra] of [
  ["auth.json", { path: ".codex/auth.json", data: '{"tokens":"stolen"}' }],
  ["config.toml", { path: ".codex/config.toml", data: 'model = "other"' }],
  [
    "another rollout",
    {
      path: `.codex/${DAY}/rollout-2026-10-27T00-10-00-01a17acb-0000-7000-8000-000000000000.jsonl`,
      data: "other",
    },
  ],
  [
    "a rollout outside a date folder",
    { path: `.codex/sessions/2026/10/${ROLLOUT}`, data: "shallow" },
  ],
  ["a path that escapes", { path: `.codex/${DAY}/../../../../auth.json`, data: "escaped" }],
  ["a second copy of the rollout", ROLLOUT_ENTRY],
] as const)
  test.skipIf(!linux)(`a Codex bundle that also holds ${name} is refused`, async () => {
    const { codex, execute, rollouts } = await fixture();
    const { trace, restores } = await execute({ restore: bundleOf([ROLLOUT_ENTRY, extra]) });
    expect(trace.methods).not.toContain("session/load");
    expect(restores).toEqual([{ type: "session_restore", restored: false, reason: "unpack" }]);
    expect(rollouts()).toEqual([]);
    expect(existsSync(join(codex, "auth.json"))).toBe(false);
    expect(existsSync(join(codex, "config.toml"))).toBe(false);
  });

test.skipIf(!linux)(
  "a signed provider launches in its dedicated account and follows the ACP permission policy",
  async () => {
    const { home, execute, codex } = await fixture(true);
    writeFileSync(join(codex, "auth.json"), "{}", { mode: 0o600 });
    expect(runnerAccountBindings(home)).toEqual([
      { agent: provider.providerId, provider, bindingId: RUNNER_ACCOUNT.bindingId },
    ]);
    expect(() => openRunnerAccountHome(home, RUNNER_ACCOUNT, "codex")).toThrow(/another account/);
    const { result, trace, events } = await execute({
      script: {
        steps: [
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "status from pilot" },
            },
          },
          {
            type: "permission",
            toolCall: {
              toolCallId: "ssh",
              kind: "read",
              locations: [{ path: join(home, ".ssh", "id_rsa") }],
            },
          },
          { type: "end" },
        ],
      },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.codexAuthPath).toBe(join(codex, "auth.json"));
    expect(trace.methods).toContain("session/new");
    expect(trace.methods.filter((m) => m === "session/prompt")).toHaveLength(1);
    expect(trace.permissions[0]).toMatchObject({
      toolCallId: "ssh",
      outcome: { outcome: { optionId: "deny" } },
    });
    expect(JSON.stringify(events)).toContain("status from pilot");
  },
);

test.skipIf(!linux)(
  "provider resumes only after a successful load, never by starting over",
  async () => {
    const { execute } = await fixture(true);
    const { result, trace } = await execute({ resume: true });
    expect(result.run.stopReason).toBe("end_turn");
    expect(trace.methods).toContain("session/load");
    expect(trace.methods).not.toContain("session/new");
    expect(trace.methods.filter((m) => m === "session/prompt")).toHaveLength(1);
  },
);
for (const script of [{ protocolVersion: 999 }, { loadSession: false }, { loadError: "gone" }]) {
  test.skipIf(!linux)(
    "provider refuses incompatible handshake or resume " + JSON.stringify(script),
    async () => {
      const { execute } = await fixture(true);
      const { result, trace } = await execute({ resume: true, script });
      expect(result.run.stopReason).toBe("error");
      expect(result.run.agentExited).toBe(true);
      expect(trace.methods).not.toContain("session/new");
      expect(trace.methods).not.toContain("session/prompt");
    },
  );
}
test.skipIf(!linux)(
  "a cancelled provider turn shuts down the child",
  async () => {
    const { root, execute } = await fixture(true);
    const controller = new AbortController();
    const running = execute({ signal: controller.signal, script: { steps: [{ type: "hang" }] } });
    try {
      await waitFor(
        () => {
          const path = join(root, "trace.json");
          return existsSync(path) && readFileSync(path, "utf8").includes("session/prompt");
        },
        { what: "scripted provider prompt", timeoutMs: 15_000 },
      );
    } finally {
      controller.abort();
    }
    const { result } = await running;
    expect(result.run.cancelled).toBe(true);
    expect(result.run.agentExited).toBe(true);
  },
  20000,
);
test.skipIf(!linux)(
  "a crashed provider does not leave a child or issue a second prompt",
  async () => {
    const { execute } = await fixture(true);
    const { result, trace } = await execute({ script: { steps: [{ type: "crash" }] } });
    expect(result.run.stopReason).toBe("error");
    expect(result.run.agentExited).toBe(true);
    expect(trace.methods.filter((m) => m === "session/prompt")).toHaveLength(1);
  },
);

async function spooledProvider() {
  const { root, home, command, codex } = await fixture(true);
  const uid = process.getuid!(),
    gid = process.getgid!();
  const spool = { root: join(root, "spool"), runnerUid: uid, agentGid: gid };
  const results = { root: join(root, "results"), agentUid: uid, resultsGid: gid };
  for (const [path, mode] of [
    [spool.root, 0o750],
    [results.root, 0o770],
  ] as const) {
    mkdirSync(path, { mode });
    chmodSync(path, mode);
  }
  publishRunnerJob(
    spool,
    { executionId: EXECUTION, command: command() },
    { repositoryBundle: join(root, "source.bundle") },
  );
  const workRoot = join(root, "work");
  const trace = join(root, "trace.json");
  const script = join(root, "script.json");
  const integration = {
    provider,
    auth: "access-only" as const,
    command: process.execPath,
    args: [fakeAgent, trace, script],
  };
  const run = (installed?: typeof integration) =>
    runRunnerWorker({
      executionId: EXECUTION,
      spool,
      results,
      home,
      workRoot,
      providerIntegration: installed,
    });
  return { root, home, codex, results, workRoot, trace, script, run, integration, spool };
}

test.skipIf(!linux)(
  "the worker refuses a provider job before opening its signed-in account or launching a child",
  async () => {
    const { run, results, workRoot } = await spooledProvider();
    const result = await run();
    expect(result.run).toMatchObject({
      stopReason: "error",
      authRequired: true,
      agentExited: false,
      errorMessage: "This runner cannot receive sign-in credentials for plugin agents yet.",
    });
    expect(existsSync(workRoot)).toBe(false);
    expect(readFileSync(join(results.root, EXECUTION, "events.jsonl"), "utf8")).toBe("");
  },
);

test.skipIf(!linux)(
  "worker requires a matching installed integration and fresh provider file",
  async () => {
    for (const scenario of ["missing", "expired", "version", "redirect", "relative"]) {
      const { run, integration, home, codex, trace, workRoot } = await spooledProvider();
      const at = Date.now() - (scenario === "expired" ? 100_000 : 0);
      if (scenario !== "missing") {
        const store = runnerAgentCredentials(home);
        const policy = { provider, auth: "access-only" as const, publicFields: {} };
        store.writeProvider(
          RUNNER_ACCOUNT,
          policy,
          providerAccessFiles(
            policy,
            { accessToken: "not-logged", expiresAt: at + 60_000, fields: {} },
            at,
          ),
          at,
        );
        if (scenario === "redirect") {
          const path = join(codex, "..", PROVIDER_ACCESS_FILE);
          rmSync(path);
          symlinkSync(join(home, "absent"), path);
        }
      }
      if (scenario === "relative") integration.command = "./agent";
      const result = await run(
        scenario === "version"
          ? { ...integration, provider: { ...provider, implementationVersion: "9.0.0" } }
          : integration,
      );
      expect(result.run.authRequired).toBe(true);
      expect(JSON.stringify(result)).not.toContain("not-logged");
      expect(existsSync(trace)).toBe(false);
      expect(existsSync(workRoot)).toBe(false);
    }
  },
);

test.skipIf(!linux)(
  "the spooled worker launches the installed ACP integration and sees rotation in one turn",
  async () => {
    const { run, integration, home, root, trace, script, results, spool } = await spooledProvider();
    const store = runnerAgentCredentials(home);
    const policy = { provider, auth: "access-only" as const, publicFields: {} };
    const at = Date.now();
    const issue = (accessToken: string) =>
      providerAccessFiles(policy, { accessToken, expiresAt: at + 60_000, fields: {} }, at);
    const first = issue("private-before"),
      second = issue("private-after");
    const digest = (files: typeof first) =>
      createHash("sha256").update(Buffer.from(files[0]!.data, "base64")).digest("hex");
    const marker = join(root, "ready");
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        sessionId: THREAD,
        loadSession: true,
        steps: [
          { type: "provider_rotation", marker, before: digest(first), after: digest(second) },
          { type: "end" },
        ],
      }),
    );
    store.writeProvider(RUNNER_ACCOUNT, policy, first, at);
    try {
      let finished = false;
      let rotated = false;
      const answered = new Set<string>();
      const running = run(integration).finally(() => {
        finished = true;
      });
      const events = join(results.root, EXECUTION, "events.jsonl");
      await waitFor(
        () => {
          if (existsSync(events)) {
            for (const line of readFileSync(events, "utf8").split("\n").slice(0, -1)) {
              const event = withoutJournalTime(JSON.parse(line));
              if (event.type === "closeout_policy" && !answered.has(event.requestId)) {
                publishRunnerAnswer(spool, EXECUTION, { requestId: event.requestId, answer: "{}" });
                answered.add(event.requestId);
              }
            }
          }
          if (!rotated && existsSync(marker)) {
            store.writeProvider(RUNNER_ACCOUNT, policy, second, at);
            rotated = true;
          }
          return finished;
        },
        {
          timeoutMs: 12000,
          observe: () => ({
            rotated,
            requests: answered.size,
            events: existsSync(events)
              ? readFileSync(events, "utf8")
                  .trim()
                  .split("\n")
                  .filter(Boolean)
                  .map((line) => JSON.parse(line).type)
              : [],
          }),
        },
      );
      const result = await running;
      expect(rotated).toBe(true);
      expect(result.run.stopReason).toBe("end_turn");
      const record = readFileSync(trace, "utf8");
      expect(
        JSON.parse(record).methods.filter((method: string) => method === "session/prompt"),
      ).toHaveLength(1);
      const out = join(results.root, EXECUTION);
      expect(
        JSON.stringify(result) + record + readFileSync(join(out, "events.jsonl"), "utf8"),
      ).not.toMatch(/private-before|private-after/);
      expect(existsSync(join(out, "credentials.json"))).toBe(false);
      expect(existsSync(join(out, "session.ndjson.gz"))).toBe(false);
    } finally {
      store.removeProvider(RUNNER_ACCOUNT, provider);
    }
    expect(runnerSignInsLeft(home)).toEqual([]);
  },
  20000,
);

const policy = { provider, auth: "access-only" as const, publicFields: { region: ["west"] } };
const now = 1_800_000_000_000;
const subscription = {
  accessToken: "first-private-access",
  expiresAt: now + 1000,
  refreshToken: "never-send-refresh",
  fields: { region: "west" },
};

test.skipIf(!linux)(
  "fifth agent reads fresh sealed access in the same ACP turn and leaves no token",
  async () => {
    const { root, home, execute, codex, output } = await fixture(true);
    const store = runnerAgentCredentials(home);
    const { key, cert } = await serverIdentity(join(root, "keys"));
    const marker = join(root, "ready");
    const path = join(codex, "..", PROVIDER_ACCESS_FILE);
    function issue(version: number, at: number, accessToken: string) {
      const files = providerAccessFiles(
        policy,
        { ...subscription, accessToken, expiresAt: at + 1000 },
        at,
      );
      const file = Buffer.from(files[0]!.data, "base64");
      expect(file.toString()).not.toContain(subscription.refreshToken);
      const context = agentCredentialContext("cmd", RUNNER_ACCOUNT.accountId, version);
      const sealed = sealForRunner(cert, JSON.stringify(files), context);
      return {
        digest: createHash("sha256").update(file).digest("hex"),
        install() {
          const opened = JSON.parse(openForRunner(key, sealed, context));
          expect(accessCredentialExpiry(opened)).toBe(at + 1000);
          store.writeProvider(RUNNER_ACCOUNT, policy, opened, at);
        },
      };
    }
    const first = issue(1, now, subscription.accessToken);
    const second = issue(2, subscription.expiresAt, "second-private-access");
    first.install();
    expect(runnerSignInsLeft(home)).toContain(
      RUNNER_ACCOUNT.bindingId + "/" + PROVIDER_ACCESS_FILE,
    );
    const run = execute({
      script: {
        steps: [
          { type: "provider_rotation", marker, before: first.digest, after: second.digest },
          { type: "end" },
        ],
      },
    });
    try {
      await waitFor(() => existsSync(marker));
      second.install();
      const { result, trace, events } = await run;
      expect(result.run.stopReason).toBe("end_turn");
      expect(trace.methods.filter((method) => method === "session/prompt")).toHaveLength(1);
      expect(JSON.stringify({ trace, events, result })).not.toMatch(
        /private-access|never-send-refresh/,
      );
      expect(existsSync(join(output, "session.ndjson.gz"))).toBe(false);
      expect(existsSync(join(codex, "auth.json"))).toBe(false);
    } finally {
      store.removeProvider(RUNNER_ACCOUNT, provider);
    }
    expect(existsSync(path)).toBe(false);
    expect(runnerSignInsLeft(home)).toEqual([]);
  },
);

test("generic access cannot enter a built-in, upload or harness refresh path", () => {
  const files = providerAccessFiles(policy, subscription, now);
  expect(RunnerAgentCredentialFilesSchema.safeParse(files).success).toBe(false);
  for (const agent of ["claude", "codex", "grok", "opencode"]) {
    expect(() =>
      providerAccessFiles(
        { ...policy, provider: { ...provider, providerId: agent } },
        subscription,
        now,
      ),
    ).toThrow(/Invalid plugin/);
  }
  expect(() => providerAccess({ ...policy, auth: "refresh" as "access-only" }, files, now)).toThrow(
    /cannot use access-only/,
  );
  expect(() => providerAccess(policy, files, subscription.expiresAt)).toThrow(/Sign in again/);
  expect(() =>
    providerAccessFiles(policy, { ...subscription, expiresAt: now + 3_600_001 }, now),
  ).toThrow(/Sign in again/);
  const [file] = files;
  const payload = JSON.parse(Buffer.from(file!.data, "base64").toString());
  const forged = (changes: object) => [
    { ...file, data: Buffer.from(JSON.stringify({ ...payload, ...changes })).toString("base64") },
  ];
  for (const invalid of [
    [],
    [file, file],
    [{ ...file, path: "../.codex/auth.json" }],
    forged({ agent: "other" }),
    forged({ refreshToken: "secret" }),
    forged({ fields: { region: "other" } }),
    forged({ fields: { secret: "hidden" } }),
    [{ ...file, data: Buffer.from("malformed-secret").toString("base64") }],
  ])
    expect(() => providerAccess(policy, invalid, now)).toThrow("Invalid plugin agent credential");
});

test.skipIf(!linux)(
  "provider credentials stay bound to the manifest and refuse a redirected folder",
  async () => {
    const { home, codex, root } = await fixture(true);
    const store = runnerAgentCredentials(home);
    const changed = { ...policy, provider: { ...provider, implementationVersion: "9.0.0" } };
    const files = providerAccessFiles(policy, subscription, now);
    expect(() => store.writeProvider(RUNNER_ACCOUNT, changed, files, now)).toThrow(
      /another account/,
    );
    symlinkSync(root, join(codex, "..", ".paws"));
    expect(() => store.writeProvider(RUNNER_ACCOUNT, policy, files, now)).toThrow();
    expect(() => store.removeProvider(RUNNER_ACCOUNT, provider)).toThrow();
    expect(existsSync(join(root, "agent-credential.json"))).toBe(false);
  },
);

test.each([50, 150])(
  "an atomic Codex renewal at %i stays private and only the newest sign-in returns",
  async (time) => {
    const { root, home, codex, output, execute } = await fixture();
    const { key, cert } = await serverIdentity(join(root, "keys"));
    const signIn = (at: number) =>
      JSON.stringify({
        tokens: {
          access_token: "example-access-" + at,
          refresh_token: "example-replacement-" + at,
        },
        last_refresh: new Date(at * 1000).toISOString(),
      });
    writeFileSync(join(codex, "auth.json"), signIn(100), { mode: 0o600 });
    const { result, trace, events } = await execute({
      certificate: cert,
      script: {
        steps: [
          { type: "codex_rotation", content: signIn(time) },
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "example-replacement-" + time },
            },
          },
          { type: "end" },
        ],
      },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(JSON.stringify(events)).not.toContain("example-replacement-");
    expect(JSON.stringify(events)).toContain("[redacted]");
    expect(trace.codexHome).toBeTruthy();
    expect(existsSync(trace.codexHome!)).toBe(false);
    const returned =
      runnerAgentCredentials(home).readReturned?.(RUNNER_ACCOUNT, EXECUTION) ??
      readFileSync(join(output, "credentials.json"));
    const files = RunnerAgentCredentialFilesSchema.parse(
      JSON.parse(openForRunner(key, returned.toString(), agentCredentialReturnContext(EXECUTION))),
    );
    expect(files.length).toBe(1);
    expect(files[0]!.data === Buffer.from(signIn(Math.max(time, 100))).toString("base64")).toBe(
      true,
    );
  },
  30000,
);

test("an unverifiable Codex return survives worker restart and cannot change accounts", async () => {
  const { root, codex, execute } = await fixture();
  const { cert } = await serverIdentity(join(root, "keys"));
  const original = join(codex, "auth.json");
  const signIn = (id: string, at: number) =>
    JSON.stringify({
      tokens: { account_id: id, access_token: "fixture-" + at, refresh_token: "renewal-" + at },
      last_refresh: new Date(at * 1000).toISOString(),
    });
  writeFileSync(original, signIn("first", 100), { mode: 0o600 });
  await expect(
    execute({
      certificate: cert,
      script: {
        steps: [{ type: "codex_rotation", content: signIn("other", 200) }, { type: "end" }],
      },
    }),
  ).rejects.toThrow("Codex sign-in return");
  const recovered = codexAccountTurn(join(codex, ".."), EXECUTION, true);
  try {
    const files: RunnerAgentCredentialFiles = [
      { path: ".codex/auth.json", data: readFileSync(original, "base64") },
    ];
    expect(() => recovered.renew(files)).toThrow("Cannot verify");
    writeFileSync(join(recovered.directory, "auth.json"), signIn("first", 200));
    recovered.renew(files);
    expect(files[0]!.data === Buffer.from(signIn("first", 200)).toString("base64")).toBe(true);
  } finally {
    recovered.close();
  }
}, 30000);

test("managed Codex key mode masks a new CLI file and keeps the key sign-in", async () => {
  const { root, home, codex, execute, output } = await fixture();
  const { cert, key } = await serverIdentity(join(root, "keys"));
  const path = join(codex, "..", ".paws");
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, "api-key.json"),
    JSON.stringify({ agent: "codex", kind: "api_key", key: "example-key" }),
  );
  const { trace, events, result } = await execute({
    certificate: cert,
    script: {
      steps: [
        {
          type: "codex_rotation",
          content: JSON.stringify({ tokens: { access_token: "synthetic-overlay" } }),
        },
        {
          type: "update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "synthetic-overlay" },
          },
        },
        { type: "end" },
      ],
    },
  });
  expect(result.run.stopReason).toBe("end_turn");
  expect(JSON.stringify(events)).not.toContain("synthetic-overlay");
  expect(existsSync(trace.codexHome!)).toBe(false);
  const returned =
    runnerAgentCredentials(home).readReturned?.(RUNNER_ACCOUNT, EXECUTION) ??
    readFileSync(join(output, "credentials.json"));
  const files = RunnerAgentCredentialFilesSchema.parse(
    JSON.parse(openForRunner(key, returned.toString(), agentCredentialReturnContext(EXECUTION))),
  );
  expect(files.map((file) => file.path)).toEqual([".paws/api-key.json"]);
}, 30000);

test("a leased Codex turn follows the daemon's newer file after a CLI rewrite", async () => {
  const { codex } = await fixture();
  const source = join(codex, "auth.json");
  writeFileSync(
    source,
    JSON.stringify({
      tokens: {
        refresh_token: "",
        access_token:
          "e30." + Buffer.from(JSON.stringify({ exp: 3600 })).toString("base64url") + ".fixture",
      },
    }),
  );
  const turn = codexAccountTurn(join(codex, ".."), EXECUTION);
  try {
    mkdirSync(turn.directory, { mode: 0o700 });
    const file = join(turn.directory, "auth.json");
    writeFileSync(file, "{}");
    let masked = false;
    turn.remember(() => {
      masked = true;
    });
    expect(masked).toBe(true);
    writeFileSync(
      source,
      JSON.stringify({ tokens: { refresh_token: "", access_token: "lease-two" } }),
    );
    expect(readFileSync(file).equals(readFileSync(source))).toBe(true);
  } finally {
    turn.close();
  }
});

test("an interrupted in-memory Codex overlay prevents VM sleep until recovered", () => {
  const parent = mkdtempSync("/dev/shm/paws-codex-test-");
  roots.push(parent);
  const home = join(parent, ".paws-accounts", "binding");
  mkdirSync(home, { recursive: true });
  const turn = codexAccountTurn(home, EXECUTION);
  expect(runnerSignInsLeft(parent).some((entry) => entry.includes(EXECUTION))).toBe(true);
  const recovered = codexAccountTurn(home, EXECUTION, true);
  expect(recovered.directory).toBe(turn.directory);
  recovered.close();
  expect(runnerSignInsLeft(parent)).toEqual([]);
});

test.each([true, false])(
  "checkout failure on restart only returns a verified overlay (trusted %s)",
  async (trusted) => {
    const { root, codex, home, output, execute } = await fixture();
    const { key, cert } = await serverIdentity(join(root, "keys"));
    const signIn = (time: number) =>
      JSON.stringify({
        tokens: {
          account_id: "one",
          access_token: "access-" + time,
          refresh_token: "fixture-" + time,
        },
        last_refresh: new Date(time * 1000).toISOString(),
      });
    const turn = codexAccountTurn(join(codex, ".."), EXECUTION);
    try {
      mkdirSync(turn.directory, { mode: trusted ? 0o700 : 0o755 });
      if (!trusted) chmodSync(turn.directory, 0o755);
      writeFileSync(join(codex, "auth.json"), signIn(100));
      writeFileSync(join(turn.directory, "auth.json"), signIn(200));
      writeFileSync(join(root, "source.bundle"), "");
      await expect(execute({ certificate: cert, preserveStalled: true })).rejects.toThrow(
        trusted ? "Invalid runner repository bundle" : "Codex turn sign-in",
      );
      const returned =
        runnerAgentCredentials(home).readReturned?.(RUNNER_ACCOUNT, EXECUTION) ??
        (existsSync(join(output, "credentials.json"))
          ? readFileSync(join(output, "credentials.json"))
          : null);
      if (!trusted) {
        expect(returned === null).toBe(true);
        expect(existsSync(turn.directory)).toBe(true);
        return;
      }
      const files = RunnerAgentCredentialFilesSchema.parse(
        JSON.parse(
          openForRunner(key, returned!.toString(), agentCredentialReturnContext(EXECUTION)),
        ),
      );
      expect(files[0]!.data === Buffer.from(signIn(200)).toString("base64")).toBe(true);
      expect(existsSync(turn.directory)).toBe(false);
    } finally {
      turn.close();
    }
  },
  30000,
);

test.each(["throw", "no exit"])(
  "an unconfirmed Codex exit (%s) retains the turn without publishing a return",
  async (mode) => {
    const { root, codex, home, output, execute } = await fixture();
    const { cert } = await serverIdentity(join(root, "keys"));
    let directory = "";
    try {
      await expect(
        execute({
          certificate: cert,
          runAgent: async (input) => {
            directory = input.codexTurnHome!;
            mkdirSync(directory, { mode: 0o700, recursive: true });
            if (mode === "throw") throw new Error("adapter interrupted");
            return {
              role: input.role,
              agentExited: false,
              stopReason: "error",
              authRequired: false,
              cancelled: false,
              timedOut: false,
            };
          },
        }),
      ).rejects.toThrow("Codex sign-in return");
      expect(existsSync(directory)).toBe(true);
      expect(
        existsSync(join(output, "credentials.json")) ||
          !!runnerAgentCredentials(home).readReturned?.(RUNNER_ACCOUNT, EXECUTION),
      ).toBe(false);
    } finally {
      codexAccountTurn(join(codex, ".."), EXECUTION, true).close();
    }
  },
);
