import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutJournalTime, type RunnerCommand } from "../src/runner-protocol";
import { AgentServiceError, isAgentServiceError, isTransient } from "../src/core";
import { setJournalSink } from "../src/journal";
import { openExecutionJournal } from "../src/runner-journal";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const executionId = "0".repeat(26);
function command(purpose: "answer" | "artifact"): Extract<RunnerCommand, { type: "task" }> {
  return {
    id: "command",
    type: "task",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "run",
    itemId: "item",
    generation: 1,
    sessionId: "session",
    sessionGeneration: 1,
    taskModeGeneration: 1,
    purpose,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    profile: { agent: "claude", model: "fixture-model" },
    account: RUNNER_ACCOUNT,
    prompt: `Return the requested ${purpose} without a code candidate`,
  };
}

for (const purpose of ["answer", "artifact"] as const) {
  test(`repository-free ${purpose} preserves its task tool authority`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-task-worker-"));
    try {
      const input = command(purpose);
      const workRoot = join(root, "work");
      const worktree = join(workRoot, executionId);
      const outputDirectory = join(root, "output");
      const home = join(root, "home");
      for (const path of [worktree, outputDirectory, home])
        mkdirSync(path, { recursive: true, mode: 0o700 });
      signInRunnerAccount(home, input.profile.agent);
      chmodSync(worktree, 0o770);
      const script = join(root, "script.json");
      const recorded = join(root, "agent.json");
      writeFileSync(
        script,
        JSON.stringify({
          model: "fixture-model",
          steps: [
            {
              type: "update",
              update: {
                sessionUpdate: "usage_update",
                used: 30,
                size: 1000,
                cost: { amount: 0.42, currency: "USD" },
              },
            },
            {
              type: "permission",
              toolCall: {
                toolCallId: "write-note",
                kind: "edit",
                locations: [{ path: join(worktree, "note.txt") }],
              },
            },
            { type: "fs_write", path: join(worktree, "note.txt"), content: "private" },
            { type: "terminal", command: "sh", args: ["-c", "printf artifact > report.txt"] },
            { type: "ask_team", question: "Include the report?" },
            { type: "publish_artifact", path: "report.txt", displayName: "Report" },
            {
              type: "update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "The requested response is ready." },
              },
            },
            { type: "end" },
          ],
        }),
      );
      const result = await executeRunnerCommand({
        job: { executionId, command: input },
        outputDirectory,
        workRoot,
        home,
        resultsGid: process.getgid!(),
        launch: {
          command: process.execPath,
          args: [
            "--no-env-file",
            fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
            recorded,
            script,
          ],
          env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
        },
        async answer(requestId) {
          const events = readFileSync(join(outputDirectory, "events.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => withoutJournalTime(JSON.parse(line)));
          const artifact = events.find(
            (event) => event.type === "artifact" && event.requestId === requestId,
          );
          if (artifact) {
            expect(readFileSync(join(outputDirectory, `artifact-${requestId}.bytes`), "utf8")).toBe(
              "artifact",
            );
            return { answer: JSON.stringify({ url: "https://fixture.invalid/report" }) };
          }
          expect(
            events.some((event) => event.type === "question" && event.requestId === requestId),
          ).toBe(true);
          return { answer: "Yes" };
        },
      });
      expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
      expect(result.run.usage).toEqual({
        cost: { amount: 0.42, currency: "USD" },
        sessionId: result.run.sessionId,
      });
      expect(result.candidateSha).toBeUndefined();
      expect(result.reviewText).toBeUndefined();
      expect(result.text).toBeUndefined();
      const trace = JSON.parse(readFileSync(recorded, "utf8"));
      expect(JSON.stringify(trace.prompts)).toContain(input.prompt);
      expect(trace.askTeam.ok).toBe(true);
      expect(trace.permissions[0].outcome.outcome).toEqual(
        purpose === "answer"
          ? { outcome: "selected", optionId: "deny" }
          : { outcome: "selected", optionId: "allow" },
      );
      if (purpose === "answer") {
        expect(trace.terminals).toMatchObject([{ ok: false }]);
        expect(trace.fs).toMatchObject([{ op: "write", ok: false }]);
        expect(trace.artifact.ok).toBe(false);
        expect(trace.tools).toEqual([
          "ask_team",
          "update_plan",
          "post_update",

          "list_checks",
        ]);
        expect(existsSync(join(worktree, "note.txt"))).toBe(false);
        expect(existsSync(join(worktree, "report.txt"))).toBe(false);
      } else {
        expect(trace.terminals).toMatchObject([{ ok: true, exitCode: 0 }]);
        expect(trace.fs).toMatchObject([{ op: "write", ok: true }]);
        expect(trace.artifact.ok).toBe(true);
        expect(trace.tools).toEqual([
          "ask_team",
          "update_plan",
          "publish_artifact",
          "post_update",
          "list_checks",
          "run_check",
        ]);
        expect(readFileSync(join(worktree, "note.txt"), "utf8")).toBe("private");
        expect(readFileSync(join(worktree, "report.txt"), "utf8")).toBe("artifact");
      }
      expect(readFileSync(join(outputDirectory, "events.jsonl"), "utf8")).toContain(
        "The requested response is ready.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("task worker refuses a replaced prepared workspace before ACP dispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-task-worker-symlink-"));
  try {
    const workRoot = join(root, "work");
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [workRoot, outputDirectory, home]) mkdirSync(path, { mode: 0o700 });
    signInRunnerAccount(home, "claude");
    symlinkSync(home, join(workRoot, executionId));
    await expect(
      executeRunnerCommand({
        job: { executionId, command: command("answer") },
        outputDirectory,
        workRoot,
        home,
        resultsGid: process.getgid!(),
        launch: { command: "/no-agent-may-launch" },
      }),
    ).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a 21st publish_artifact is a tool error and the run still finishes", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-task-worker-limit-"));
  try {
    const workRoot = join(root, "work");
    const worktree = join(workRoot, executionId);
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [worktree, outputDirectory, home])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    signInRunnerAccount(home, "claude");
    chmodSync(worktree, 0o770);
    for (let index = 1; index <= 21; index++)
      writeFileSync(join(worktree, `screen-${index}.png`), `screen ${index}`);
    const script = join(root, "script.json");
    const recorded = join(root, "agent.json");
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps: [
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "publish_artifact",
            path: `screen-${index + 1}.png`,
          })),
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Published what fits." },
            },
          },
          { type: "end" },
        ],
      }),
    );
    const answered: string[] = [];
    const result = await executeRunnerCommand({
      job: { executionId, command: command("artifact") },
      outputDirectory,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [
          "--no-env-file",
          fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
          recorded,
          script,
        ],
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      },
      async answer(requestId) {
        answered.push(requestId);
        return { answer: JSON.stringify({ url: `https://fixture.invalid/${requestId}` }) };
      },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(result.run.errorMessage).toBeUndefined();
    const trace = JSON.parse(readFileSync(recorded, "utf8"));
    expect(trace.artifact.ok).toBe(false);
    expect(trace.artifact.error).toContain("20 artifacts per run");
    expect(trace.artifact.error).toContain("0 slots are left");
    expect(trace.artifact.error).toContain("screen-21.png");
    const published = readFileSync(join(outputDirectory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => withoutJournalTime(JSON.parse(line)))
      .filter((event) => event.type === "artifact");
    expect(published).toHaveLength(20);
    expect(published.map((event) => event.artifact.path)).toEqual(
      Array.from({ length: 20 }, (_, index) => `screen-${index + 1}.png`),
    );
    expect(answered).toHaveLength(20);
    expect(readFileSync(join(outputDirectory, "events.jsonl"), "utf8")).toContain(
      "Published what fits.",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ask_team context reaches the runner journal's question event", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-task-worker-context-"));
  mkdirSync(join(root, "journal"), { mode: 0o700 });
  const journal = openExecutionJournal(join(root, "journal"));
  try {
    const workRoot = join(root, "work");
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [join(workRoot, executionId), outputDirectory, home])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(join(workRoot, executionId), 0o770);
    signInRunnerAccount(home, "claude");
    const script = join(root, "script.json");
    const recorded = join(root, "agent.json");
    const context = "1. escape-a\n2. escape-b\n16. escape-p";
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps: [
          { type: "ask_team", question: "Too much?", context: "x".repeat(16_385) },
          {
            type: "ask_team",
            question: "Which of these 16 candidate review escapes are confirmed?",
            options: ["All", "None"],
            context,
          },
          { type: "end" },
        ],
      }),
    );
    const input = command("answer");
    const answered: string[] = [];
    const result = await executeRunnerCommand({
      job: { executionId, command: input },
      outputDirectory,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [
          "--no-env-file",
          fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
          recorded,
          script,
        ],
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      },
      async answer(requestId) {
        answered.push(requestId);
        return { answer: "All" };
      },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(answered).toHaveLength(1);
    expect(JSON.parse(readFileSync(recorded, "utf8")).askTeam.ok).toBe(true);
    const execution = journal.admit(input, Date.now())!;
    await journal.ingest(execution.id, readFileSync(join(outputDirectory, "events.jsonl")));
    expect(
      journal
        .pending(execution.id)
        .map((entry) => entry.event)
        .filter((event) => event.type === "question"),
    ).toEqual([
      {
        type: "question",
        text: "Which of these 16 candidate review escapes are confirmed?",
        context,
        options: ["All", "None"],
      },
    ]);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an aborted adapter turn persists its agent failure reason", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-worker-abort-"));
  try {
    const workRoot = join(root, "work");
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [join(workRoot, executionId), outputDirectory, home])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(join(workRoot, executionId), 0o770);
    signInRunnerAccount(home, "claude");
    const result = await executeRunnerCommand({
      job: { executionId, command: command("answer") },
      outputDirectory,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      async runAgent() {
        return {
          role: "implementer",
          stopReason: "error",
          errorMessage: "turn aborted: interrupted",
          agentExited: true,
          cancelled: false,
          timedOut: false,
          authRequired: false,
        };
      },
    });
    expect(result.run.errorMessage).toContain("Run failed during agent:");
    expect(result.run.errorMessage).toContain("turn aborted: interrupted");
    expect(result.run.errorMessage).not.toContain("Cause: Error.");
    expect(
      JSON.parse(readFileSync(join(outputDirectory, "result.json"), "utf8")).run.errorMessage,
    ).toBe(result.run.errorMessage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function failedTurn(
  ended: Record<string, unknown>,
  setup: (home: string) => void = () => {},
  duringTurn?: () => void,
): Promise<string | undefined> {
  const root = mkdtempSync(join(tmpdir(), "paws-worker-failed-"));
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const workRoot = join(root, "work");
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [join(workRoot, executionId), outputDirectory, home])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(join(workRoot, executionId), 0o770);
    signInRunnerAccount(home, "claude");
    setup(signInRunnerAccount(home, "claude"));
    const result = await executeRunnerCommand({
      job: { executionId, command: command("answer") },
      outputDirectory,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      async runAgent(input) {
        duringTurn?.();
        await input.onEvent?.({
          type: "progress",
          text: String(ended.errorMessage ?? "worker progress"),
        });
        return {
          role: "implementer",
          stopReason: "error",
          agentExited: true,
          cancelled: false,
          timedOut: false,
          authRequired: false,
          ...ended,
        };
      },
    });
    expect(lines.filter((line) => line.includes("agent turn failed"))).toEqual([
      expect.stringContaining(result.run.errorMessage!),
    ]);
    const written = JSON.parse(readFileSync(join(outputDirectory, "result.json"), "utf8"));
    expect(written).toMatchObject({
      executionId,
      commandId: result.commandId,
      run: {
        role: result.run.role,
        stopReason: result.run.stopReason,
        errorMessage: result.run.errorMessage,
      },
    });
    const events = readFileSync(join(outputDirectory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(JSON.stringify(events)).not.toContain("synthetic-next-key");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "acp",
        event: expect.objectContaining({ type: "progress" }),
      }),
    );
    return result.run.errorMessage;
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a killed agent's failure reason names the signal and how long the turn ran", async () => {
  expect(
    await failedTurn({
      errorMessage: "ACP connection closed",
      exitSignal: "SIGKILL",
      durationMs: 7_200_000,
    }),
  ).toBe(
    "Run failed during agent: ACP connection closed. The agent process was killed by SIGKILL. The turn ran 2 hours.",
  );
});

test("an agent's own error stays in the failure reason", async () => {
  const reason = await failedTurn({
    errorMessage: "rate limited",
    exitCode: 1,
    durationMs: 95_000,
  });
  expect(reason).toBe(
    "Run failed during agent: rate limited. The agent process exited with code 1. The turn ran 1 minute.",
  );
});

test("a turn stopped at its time limit names the limit", async () => {
  const reason = await failedTurn({
    stopReason: "timeout",
    timedOut: true,
    timeLimitMs: 10_800_000,
    durationMs: 10_801_000,
  });
  expect(reason).toBe(
    "Run failed during agent: Paws stopped it at its time limit of 3 hours. The turn ran 3 hours.",
  );
});

test("an agent error keeps provider credentials out of the failure reason", async () => {
  const key = "account-key-0123456789";
  const reason = await failedTurn(
    {
      errorMessage: `Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz ${key} Authorization: Bearer abc.def`,
    },
    (home) => {
      mkdirSync(join(home, ".paws"), { recursive: true });
      writeFileSync(
        join(home, ".paws", "api-key.json"),
        JSON.stringify({ kind: "api_key", agent: "codex", key }),
      );
    },
  );
  expect(reason).toStartWith("Run failed during agent: Incorrect API key provided: [redacted]");
  expect(reason).not.toContain("sk-abcdefghij");
  expect(reason).not.toContain(key);
  expect(reason).not.toContain("abc.def");
});

async function thrownTurn(fail: (outputDirectory: string) => Error, damaged = false) {
  const root = mkdtempSync(join(tmpdir(), "paws-worker-thrown-"));
  const key = "account-key-0123456789";
  const workRoot = join(root, "work");
  const outputDirectory = join(root, "output");
  const home = join(root, "home");
  for (const path of [join(workRoot, executionId), outputDirectory, home])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(join(workRoot, executionId), 0o770);
  const accountHome = signInRunnerAccount(home, "claude");
  mkdirSync(join(accountHome, ".paws"), { recursive: true });
  writeFileSync(
    join(accountHome, ".paws", "api-key.json"),
    damaged ? "broken-file-contents" : JSON.stringify({ kind: "api_key", agent: "codex", key }),
  );
  const outcome = executeRunnerCommand({
    job: { executionId, command: command("answer") },
    outputDirectory,
    workRoot,
    home,
    resultsGid: process.getgid!(),
    async runAgent() {
      throw fail(outputDirectory);
    },
  }).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  return { root, key, outputDirectory, outcome: await outcome };
}

test.each([
  ["x is not a function", "x is not a function"],
  [
    "request failed with sk-abcdefghijklmnopqrstuvwxyz and account-key-0123456789",
    "request failed with [redacted] and [redacted]",
  ],
  ["", ""],
])("a thrown TypeError preserves its redacted message (%s)", async (message, redacted) => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const thrown = await thrownTurn(() => new TypeError(message));
    try {
      const result = JSON.parse(readFileSync(join(thrown.outputDirectory, "result.json"), "utf8"));
      expect(result.run.errorMessage).toBe(
        `Run failed during agent: ${redacted ? `TypeError: ${redacted}` : "Error."}`,
      );
      expect(lines.filter((line) => line.startsWith("runner failure unclassified "))).toEqual(
        redacted ? [`runner failure unclassified TypeError: ${redacted}`] : [],
      );
    } finally {
      rmSync(thrown.root, { recursive: true, force: true });
    }
  } finally {
    restore();
  }
});

test("a thrown provider error still qualifies for a retry", async () => {
  const thrown = await thrownTurn(() => new Error("API Error: 529 overloaded"));
  try {
    expect(thrown.outcome).toHaveProperty("result");
    const result = JSON.parse(readFileSync(join(thrown.outputDirectory, "result.json"), "utf8"));
    const message = result.run.errorMessage;
    expect(message).toBe("Run failed during agent: api_error: temporary provider failure.");
    expect(isAgentServiceError(message)).toBe(true);
    expect(isTransient(new AgentServiceError(message))).toBe(true);
  } finally {
    rmSync(thrown.root, { recursive: true, force: true });
  }
});

test("a thrown worker failure keeps provider credentials out of result.json", async () => {
  const thrown = await thrownTurn(
    () =>
      new Error(
        "Candidate attribution rejected: unexpected Co-authored-by: account-key-0123456789",
      ),
  );
  try {
    const written = readFileSync(join(thrown.outputDirectory, "result.json"), "utf8");
    expect(written).toContain("Run failed during agent: Commit attribution rejected.");
    expect(written).not.toContain(thrown.key);
  } finally {
    rmSync(thrown.root, { recursive: true, force: true });
  }
});

test("a thrown worker failure that cannot write result.json leaves no staging file", async () => {
  const thrown = await thrownTurn((outputDirectory) => {
    mkdirSync(join(outputDirectory, "result.json", "taken"), { recursive: true });
    return new Error("agent crashed");
  });
  try {
    expect(thrown.outcome).toHaveProperty("error");
    expect(readdirSync(thrown.outputDirectory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    rmSync(thrown.root, { recursive: true, force: true });
  }
});

test("a recognised provider failure keeps the agent's own message beside its cause", async () => {
  expect(
    await failedTurn({ errorMessage: "API Error: 500 database unavailable", durationMs: 4_000 }),
  ).toBe(
    "Run failed during agent: api_error: temporary provider failure. API Error: 500 database unavailable. The turn ran 4 seconds.",
  );
});

for (const publishArtifacts of [true, false]) {
  test(`a plan task ${publishArtifacts ? "with" : "without"} publishArtifacts ${publishArtifacts ? "publishes" : "has no"} mocks`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-task-worker-"));
    try {
      const input = {
        ...command("answer"),
        purpose: "plan" as const,
        ...(publishArtifacts ? { publishArtifacts: true as const } : {}),
      };
      const workRoot = join(root, "work");
      const worktree = join(workRoot, executionId);
      const outputDirectory = join(root, "output");
      const home = join(root, "home");
      for (const path of [worktree, outputDirectory, home])
        mkdirSync(path, { recursive: true, mode: 0o700 });
      signInRunnerAccount(home, input.profile.agent);
      chmodSync(worktree, 0o770);
      writeFileSync(join(worktree, "screen.png"), "png");
      const script = join(root, "script.json");
      const recorded = join(root, "agent.json");
      writeFileSync(
        script,
        JSON.stringify({
          model: "fixture-model",
          steps: [
            { type: "publish_artifact", path: "screen.png", displayName: "Screen" },
            { type: "end" },
          ],
        }),
      );
      const result = await executeRunnerCommand({
        job: { executionId, command: input },
        outputDirectory,
        workRoot,
        home,
        resultsGid: process.getgid!(),
        launch: {
          command: process.execPath,
          args: [
            "--no-env-file",
            fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
            recorded,
            script,
          ],
          env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
        },
        async answer(requestId) {
          expect(readFileSync(join(outputDirectory, `artifact-${requestId}.bytes`), "utf8")).toBe(
            "png",
          );
          return { answer: JSON.stringify({ url: "https://fixture.invalid/screen" }) };
        },
      });
      expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
      const trace = JSON.parse(readFileSync(recorded, "utf8"));
      expect(trace.artifact.ok).toBe(publishArtifacts);
      expect(trace.tools.includes("publish_artifact")).toBe(publishArtifacts);
      expect(
        readFileSync(join(outputDirectory, "events.jsonl"), "utf8").includes('"type":"artifact"'),
      ).toBe(publishArtifacts);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a read-only plan task's offered tool goes out as a tool event and its answer reaches the agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-task-worker-tools-"));
  try {
    const tools = [{ name: "consult_agent", description: "Ask another agent.", inputSchema: {} }];
    const input = { ...command("answer"), purpose: "plan" as const, tools };
    const workRoot = join(root, "work");
    const worktree = join(workRoot, executionId);
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const path of [worktree, outputDirectory, home])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    signInRunnerAccount(home, input.profile.agent);
    chmodSync(worktree, 0o770);
    const script = join(root, "script.json");
    const recorded = join(root, "agent.json");
    writeFileSync(
      script,
      JSON.stringify({
        model: "fixture-model",
        steps: [
          { type: "host_tool", name: "consult_agent", arguments: { question: "Split it?" } },
          { type: "fs_write", path: join(worktree, "plan.md"), content: "denied" },
          { type: "end" },
        ],
      }),
    );
    const answered: string[] = [];
    const result = await executeRunnerCommand({
      job: { executionId, command: input },
      outputDirectory,
      workRoot,
      home,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [
          "--no-env-file",
          fileURLToPath(new URL("../src/acp/testing/fake-agent.ts", import.meta.url)),
          recorded,
          script,
        ],
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      },
      async answer(requestId) {
        answered.push(requestId);
        return { answer: JSON.stringify({ text: "Split it in two." }) };
      },
    });
    expect(result.run.stopReason, result.run.errorMessage).toBe("end_turn");
    const tool = readFileSync(join(outputDirectory, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => withoutJournalTime(JSON.parse(line)))
      .filter((event) => event.type === "tool");
    expect(tool).toEqual([
      {
        type: "tool",
        requestId: answered[0],
        name: "consult_agent",
        arguments: { question: "Split it?" },
      },
    ]);
    const trace = JSON.parse(readFileSync(recorded, "utf8"));
    expect(trace.tools).toContain("consult_agent");
    expect(trace.hostTools).toEqual([
      { name: "consult_agent", ok: true, text: "Split it in two." },
    ]);
    expect(trace.fs).toMatchObject([{ op: "write", ok: false }]);
    expect(existsSync(join(worktree, "plan.md"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a direct worker job with a plugin ID cannot use a built-in account or launch ACP", async () => {
  const outputDirectory = mkdtempSync(join(tmpdir(), "paws-unknown-agent-"));
  try {
    const input = command("answer");
    input.profile.agent = "sample-agent";
    const result = await executeRunnerCommand({
      job: { executionId, command: input },
      outputDirectory,
      workRoot: join(outputDirectory, "work"),
      home: join(outputDirectory, "not-created"),
      resultsGid: process.getgid!(),
      async runAgent() {
        throw new Error("unexpected ACP launch");
      },
    });
    expect(result.run.errorMessage).toContain("Unknown agent on this runner: sample-agent");
    expect(existsSync(join(outputDirectory, "not-created"))).toBe(false);
  } finally {
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});

test("the worker redacts both the launch key and its replacement from agent failures", async () => {
  const first = "synthetic-first-key";
  const next = "synthetic-next-key";
  let path = "";
  const deliver = (key: string) =>
    writeFileSync(path, JSON.stringify({ kind: "api_key", agent: "claude", key }));
  const reason = await failedTurn(
    { errorMessage: `provider failed with ${first} then ${next}`, exitCode: 1 },
    (home) => {
      mkdirSync(join(home, ".paws"), { recursive: true });
      path = join(home, ".paws/api-key.json");
      deliver(first);
    },
    () => deliver(next),
  );
  expect(reason).toContain("provider failed with [redacted] then [redacted]");
});

test("short account values cannot rename event types or change the persisted stop reason", async () => {
  let path = "";
  const put = (key: string) =>
    writeFileSync(path, JSON.stringify({ kind: "api_key", agent: "claude", key }));
  await failedTurn(
    { errorMessage: "provider refused", exitCode: 1 },
    (home) => {
      mkdirSync(join(home, ".paws"), { recursive: true });
      path = join(home, ".paws/api-key.json");
      put("progress");
    },
    () => put("error"),
  );
});

test("damaged sign-ins cannot hide the worker failure or leak its contents", async () => {
  const turn = await thrownTurn(() => new Error("broken-file-contents"), true);
  try {
    const saved = JSON.parse(readFileSync(join(turn.outputDirectory, "result.json"), "utf8"));
    expect(saved.run.errorMessage).toContain("sign-in is unreadable");
    expect(turn.outcome).toMatchObject({ result: saved });
    expect(JSON.stringify(saved)).not.toContain("broken-file-contents");
  } finally {
    rmSync(turn.root, { recursive: true, force: true });
  }
});
