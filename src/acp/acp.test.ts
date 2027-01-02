import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { git } from "./git";
import { setJournalSink } from "../journal";
import * as gitCommands from "./git";
import { AccountRedaction } from "./account-redaction";
import { minimalAgentEnv } from "./env";
import { executeItem } from "./executor";
import { runAgent, withTimeout } from "./run";
import { createUpdateLimiter } from "./ask-team";
import * as closeoutSpec from "../closeout-spec";
import { createAcpPromptLifecycle } from "./lifecycle";
import type { ArtifactSnapshot, PublishArtifactContext } from "./artifacts";
import type { FakeResult, FakeScript, FakeStep } from "./testing/script";
import { waitFor } from "../../test/wait-for";
import { FOLLOW_UP_INTERRUPTION, type AcpEvent, type RunAgentOptions } from "./types";

const fakeAgent = new URL("./testing/fake-agent.ts", import.meta.url).pathname;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("minimal env drops tokens and cloud keys and keeps HOME", () => {
  const env = minimalAgentEnv({
    HOME: "/home/dev",
    PATH: "/usr/bin",
    GH_TOKEN: "gh",
    GITHUB_TOKEN: "github",
    SSH_AUTH_SOCK: "/tmp/ssh",
    AWS_SECRET_ACCESS_KEY: "aws",
    ANTHROPIC_API_KEY: "sk",
    OPENAI_API_KEY: "sk",
    XAI_API_KEY: "xai-secret",
    PAWS_S3_BUCKET: "bucket",
    PAWS_S3_ENDPOINT: "https://s3.example.invalid",
    PAWS_S3_REGION: "region",
    PAWS_S3_ACCESS_KEY_ID: "key",
    PAWS_S3_SECRET_ACCESS_KEY: "secret",
    PAWS_S3_SESSION_TOKEN: "token",
  });
  expect(env.HOME).toBe("/home/dev");
  expect(env.PATH).toBe("/usr/bin");
  expect(env.GH_TOKEN).toBeUndefined();
  expect(env.GITHUB_TOKEN).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.XAI_API_KEY).toBeUndefined();
  for (const name of Object.keys(env)) expect(name.startsWith("PAWS_S3_")).toBe(false);
});

test("initialize reports auth methods and does not call authenticate", async () => {
  const layout = await layoutRepo();
  const script: FakeScript = {
    authMethods: [
      { id: "claude-ai-login", name: "Claude Subscription", type: "terminal" },
      { id: "api-key", name: "API key" },
    ],
    steps: [],
  };
  const files = await writeScript(layout.root, script);
  const { auth } = await runAgent({
    role: "implementer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "auth-methods",
    prompt: "",
    prepareOnly: true,
    checkpoint: false,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
  });
  expect(auth!.authenticateCalled).toBe(false);
  expect(auth!.credentialsRead).toBe(false);
  expect(auth!.terminalAuthAdvertised).toBe(true);
  expect(auth!.protocolAuthAdvertised).toBe(true);
  expect(auth!.authMethods.map((method) => method.id)).toEqual(["claude-ai-login", "api-key"]);
  const trace = await readResult(files.resultPath);
  expect(trace.methods).not.toContain("authenticate");
});

test("fake agent streams events, guards permissions, and checkpoints", async () => {
  const layout = await layoutRepo();
  const events: AcpEvent[] = [];
  const script: FakeScript = {
    authMethods: [{ id: "claude-ai-login", name: "Claude Subscription", type: "terminal" }],
    steps: [
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello from agent" },
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "edit readme", priority: "high", status: "pending" }],
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Edit README",
          kind: "edit",
          status: "pending",
          locations: [{ path: join(layout.worktree, "README.md") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "edit",
          title: "Edit README",
          kind: "edit",
          locations: [{ path: join(layout.worktree, "README.md") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "ssh",
          title: "read ssh",
          kind: "read",
          locations: [{ path: join(layout.home, ".ssh", "id_rsa") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "paws",
          title: "read paws db",
          kind: "read",
          locations: [{ path: join(layout.pawsRoot, "paws.db") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "gh-config",
          title: "read gh config",
          kind: "read",
          locations: [{ path: join(layout.home, ".config", "gh", "hosts.yml") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "keychain",
          title: "read keychain",
          kind: "read",
          locations: [{ path: join(layout.home, "Library", "Keychains", "login.keychain-db") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "push",
          title: "git push",
          kind: "execute",
          rawInput: { command: "git push origin HEAD" },
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "gh",
          title: "gh pr create",
          kind: "execute",
          rawInput: { command: "gh pr create" },
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "test",
          title: "bun test",
          kind: "execute",
          rawInput: { command: "bun test" },
        },
      },
      { type: "fs_write", path: join(layout.worktree, "notes.txt"), content: "wip\n" },
      { type: "fs_write", path: join(layout.home, ".ssh", "stolen"), content: "nope" },
      { type: "fs_read", path: join(layout.worktree, "README.md") },
      { type: "terminal", command: "printf", args: ["ok"] },
      { type: "terminal", command: "git", args: ["push"] },
      { type: "end", stopReason: "end_turn" },
    ],
  };
  const files = await writeScript(layout.root, script);
  const result = await executeItem({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-1",
    owner: "acme",
    repo: "demo",
    remoteUrl: layout.source,
    prompt: "add notes",
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 10_000,
    onEvent: (event) => {
      events.push(event);
    },
  });

  expect(result.branch).toBe("paws/eng-1");
  expect(result.run.auth?.authenticateCalled).toBe(false);
  expect(result.run.acpStopReason).toBe("end_turn");
  expect(result.run.checkpoint?.committed).toBe(true);
  expect(result.run.agentExited).toBe(true);
  expect(await readFile(join(layout.worktree, "notes.txt"), "utf8")).toBe("wip\n");
  await expect(readFile(join(layout.home, ".ssh", "stolen"), "utf8")).rejects.toThrow();

  const trace = await readResult(files.resultPath);
  expect(trace.methods).not.toContain("authenticate");
  expect(outcome(trace, "edit")).toBe("allow");
  expect(outcome(trace, "test")).toBe("allow");
  for (const id of ["ssh", "paws", "gh-config", "keychain", "push", "gh"]) {
    expect(outcome(trace, id), id).toBe("deny");
  }
  expect(trace.fs.find((entry) => entry.path.endsWith("notes.txt"))?.ok).toBe(true);
  expect(trace.fs.find((entry) => entry.path.endsWith("stolen"))?.ok).toBe(false);
  expect(trace.fs.find((entry) => entry.op === "read")?.content).toBe("hello\n");
  expect(trace.terminals.find((entry) => entry.command === "printf")).toMatchObject({
    ok: true,
    output: "ok",
  });
  expect(trace.terminals.find((entry) => entry.command === "git")?.ok).toBe(false);

  expect(events.some((event) => event.type === "auth_checked")).toBe(true);
  expect(events.some((event) => event.type === "session_started")).toBe(true);
  expect(
    events.some(
      (event) =>
        event.type === "session_update" &&
        event.update.sessionUpdate === "agent_message_chunk" &&
        event.update.content.type === "text" &&
        event.update.content.text === "hello from agent",
    ),
  ).toBe(true);
  expect(
    events.some((event) => event.type === "prompt_complete" && event.stopReason === "end_turn"),
  ).toBe(true);
  expect(events.some((event) => event.type === "checkpoint" && event.checkpoint.committed)).toBe(
    true,
  );
  const transcript = await readFile(join(layout.pawsRoot, "runs", "run-1", "acp.jsonl"), "utf8");
  expect(transcript).toContain("hello from agent");
}, 20_000);

test.each([
  { options: ["yes", "no"] },
  {
    options: [
      { label: "Include archived", value: "yes" },
      { label: "Exclude archived", value: "no" },
    ],
  },
])("ask_team preserves choices through the injected MCP tool: %j", async ({ options }) => {
  const layout = await layoutRepo();
  const script: FakeScript = {
    steps: [{ type: "ask_team", question: "Include archived rows?", options }],
  };
  const files = await writeScript(layout.root, script);
  const result = await runAgent({
    profile: { agent: "codex", model: null },
    role: "reviewer",
    itemId: "ENG-1",
    runId: "run-ask",
    prompt: "need a decision",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    askTeam: {
      async ask(request) {
        expect(request.question).toBe("Include archived rows?");
        expect(request.options).toEqual(options);
        return { answer: "yes" };
      },
    },
    onEvent: () => undefined,
  });
  expect(result.acpStopReason).toBe("end_turn");
  const trace = await readResult(files.resultPath);
  expect(trace.askTeam).toEqual({ ok: true, text: "yes" });
  expect(trace.tools).toEqual([
    "ask_team",

    "list_checks",
    "run_check",
  ]);
  expect(trace.mcpServers[0]?.name).toBe("paws");
  expect(trace.methods).not.toContain("authenticate");
});

test("a turn error keeps the agent's error data in the error message", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      {
        type: "turn_error",
        message: "Internal error",
        data: {
          message: "You've hit your usage limit. Try again in 3 hours.",
          codexErrorInfo: "usageLimitExceeded",
        },
      },
    ],
  });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-quota",
    prompt: "work",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    onEvent: () => undefined,
  });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("You've hit your usage limit. Try again in 3 hours.");
});

test.each(["claude", "codex"])(
  "%s's own code for a spent plan reaches the result in any words",
  async (agent) => {
    const layout = await layoutRepo();
    const resetsAt = Date.now() + 3_600_000;
    const files = await writeScript(layout.root, {
      steps: [
        {
          type: "turn_error",
          code: -32003,
          message: "Zzyzx",
          data: { resetsAt: new Date(resetsAt).toISOString() },
        },
      ],
    });
    const result = await runAgent({
      profile: { agent, model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: "run-limit",
      prompt: "work",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      onEvent: () => undefined,
    });
    expect(result.agentFailure).toEqual({ kind: "usage_limit", resetsAt });
  },
);

test.each([
  {
    options: [{ label: "Accept as a pre-existing runner failure and proceed", value: "proceed" }],
    error: "at most 24 characters",
  },
  { options: ["Retry", "Accept", "Split", "Stop"], error: "at most 3 options" },
  {
    options: [{ label: "Rebase", value: "r".repeat(90) }],
    error: "values must be at most 80 characters",
  },
])("ask_team refuses options Linear would show as a dropdown: %j", async ({ options, error }) => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [{ type: "ask_team", question: "How should the test check go?", options }],
  });
  let asked = false;
  await runAgent({
    profile: { agent: "codex", model: null },
    role: "reviewer",
    itemId: "ENG-1",
    runId: "run-ask-long",
    prompt: "need a decision",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    askTeam: {
      async ask() {
        asked = true;
        return { answer: "retry" };
      },
    },
    onEvent: () => undefined,
  });
  const trace = await readResult(files.resultPath);
  expect(asked).toBe(false);
  expect(trace.askTeam?.ok).toBe(false);
  expect(trace.askTeam?.error).toContain(error);
});

test("ask_team accepts an option value of 80 characters", async () => {
  const layout = await layoutRepo();
  const options = [{ label: "Rebase", value: "r".repeat(80) }];
  const files = await writeScript(layout.root, {
    steps: [{ type: "ask_team", question: "How should the test check go?", options }],
  });
  let asked: unknown;
  await runAgent({
    profile: { agent: "codex", model: null },
    role: "reviewer",
    itemId: "ENG-1",
    runId: "run-ask-value",
    prompt: "need a decision",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    askTeam: {
      async ask(request) {
        asked = request.options;
        return { answer: "Rebase" };
      },
    },
    onEvent: () => undefined,
  });
  const trace = await readResult(files.resultPath);
  expect(trace.askTeam?.ok).toBe(true);
  expect(asked).toEqual(options);
});

for (const capability of ["image", "embeddedContext", "fallback"] as const) {
  test(`agent input files use negotiated ${capability} prompt content`, async () => {
    const layout = await layoutRepo();
    const inputPath = join(layout.worktree, "input.png");
    await writeFile(inputPath, "image bytes");
    const files = await writeScript(layout.root, {
      promptCapabilities:
        capability === "image"
          ? { image: true }
          : capability === "embeddedContext"
            ? { embeddedContext: true }
            : {},
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: `input-${capability}`,
      prompt: "Describe the input.",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      checkpoint: false,
      inputFiles: [
        { path: inputPath, mimeType: "image/png", bytes: new TextEncoder().encode("image bytes") },
      ],
    });
    expect(result.stopReason).toBe("end_turn");
    const trace = await readResult(files.resultPath);
    const prompt = trace.prompts?.[0] as Array<Record<string, unknown>>;
    expect(prompt[0]).toEqual({ type: "text", text: "Describe the input." });
    expect(prompt[1]).toEqual({ type: "text", text: "Input file: ./input.png (image/png)" });
    expect(prompt).toHaveLength(capability === "fallback" ? 2 : 3);
    if (capability === "image")
      expect(prompt[2]).toMatchObject({
        type: "image",
        data: Buffer.from("image bytes").toString("base64"),
        mimeType: "image/png",
      });
    if (capability === "embeddedContext")
      expect(prompt[2]).toMatchObject({
        type: "resource",
        resource: { blob: Buffer.from("image bytes").toString("base64"), mimeType: "image/png" },
      });
    expect(JSON.stringify(prompt)).not.toContain("uploads.linear.app");
  });
}

test("publish_artifact publishes a snapshot through MCP without an ask_team hook", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "shot.png"), content: "image bytes" },
      { type: "publish_artifact", path: "shot.png", displayName: "shot[1].png" },
      { type: "end" },
    ],
  });
  let received: ArtifactSnapshot | undefined;
  let context: PublishArtifactContext | undefined;
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-artifact",
    prompt: "Return a screenshot.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    publishArtifact: {
      publish: async (artifact, input) => {
        received = artifact;
        context = input;
        await writeFile(join(layout.worktree, "shot.png"), "changed after snapshot");
        return { url: "https://uploads.example/asset.png" };
      },
    },
  });
  expect(result.stopReason).toBe("end_turn");
  expect(await received?.bytes.text()).toBe("image bytes");
  expect(received?.mimeType).toBe("image/png");
  expect(context?.itemId).toBe("ENG-1");
  expect(context?.runId).toBe("run-artifact");
  expect(context?.worktreePath).toBe(layout.worktree);
  expect(context?.role).toBe("implementer");
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual([
    "publish_artifact",

    "list_checks",
    "run_check",
  ]);
  expect(trace.artifact).toEqual({
    ok: true,
    text: "![shot\\[1\\].png](<https://uploads.example/asset.png>)",
  });
});

test.each([
  { path: ".env", maxBytes: 10, message: "secrets or credentials" },
  { path: "report.txt", maxBytes: 4, message: "exceeds 4 bytes" },
])("publish_artifact rejects $path before invoking the host upload hook", async (input) => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, input.path), content: "12345" },
      { type: "publish_artifact", path: input.path },
      { type: "end" },
    ],
  });
  let uploads = 0;
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-denied-artifact",
    prompt: "Publish a file.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    artifactLimits: { maxBytes: input.maxBytes },
    publishArtifact: {
      publish: async () => {
        uploads += 1;
        return { url: "https://uploads.example/asset" };
      },
    },
  });
  expect(uploads).toBe(0);
  expect((await readResult(files.resultPath)).artifact?.error).toContain(input.message);
});

test.each(["hook failure", "signed URL"])(
  "publish_artifact hides credentials from %s",
  async (mode) => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      steps: [
        { type: "fs_write", path: join(layout.worktree, "report.txt"), content: "report" },
        { type: "publish_artifact", path: "report.txt" },
        { type: "end" },
      ],
    });
    await runAgent({
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: "run-private-upload-error",
      prompt: "Publish a file.",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      checkpoint: false,
      publishArtifact: {
        publish: async () => {
          if (mode === "hook failure") throw new Error("upload failed: bearer secret-token");
          return { url: "https://uploads.example/upload?token=secret-token" };
        },
      },
    });
    const error = (await readResult(files.resultPath)).artifact?.error;
    expect(error).toContain(mode === "hook failure" ? "upload failed" : "invalid asset URL");
    expect(error).not.toContain("secret-token");
    expect(error).not.toContain("https://uploads.example/upload");
  },
);

for (const leftover of [true, false]) {
  test(`the agent's commits stand and Paws ${leftover ? "saves only leftovers" : "adds no commit"}`, async () => {
    const layout = await layoutRepo();
    const commit = (args: string[]) => ({
      type: "terminal" as const,
      command: "git",
      args: ["-c", "user.name=Agent", "-c", "user.email=agent@example.invalid", ...args],
      cwd: layout.worktree,
    });
    const files = await writeScript(layout.root, {
      steps: [
        { type: "fs_write", path: join(layout.worktree, "a.txt"), content: "a\n" },
        commit(["add", "a.txt"]),
        commit(["commit", "-m", "Add a.txt"]),
        ...(leftover
          ? [{ type: "fs_write" as const, path: join(layout.worktree, "b.txt"), content: "b\n" }]
          : []),
        { type: "end" },
      ],
    });
    await runAgent({
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: "run-commits",
      prompt: "Commit your work.",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
    });
    const subjects = (await git(["-C", layout.worktree, "log", "--format=%s", "-2"]))
      .trim()
      .split("\n");
    expect(subjects).toEqual(
      leftover
        ? ["Save changes the agent left uncommitted (the agent finished)", "Add a.txt"]
        : ["Add a.txt", subjects[1]!],
    );
  });
}

test("update_plan replaces the working checklist through the host tool", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      {
        type: "update_plan",
        steps: [
          { content: " Read the export ", status: "completed" },
          { content: "Write the parser", status: "in_progress" },
        ],
      },
      { type: "end" },
    ],
  });
  const plans: unknown[] = [];
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-plan",
    prompt: "Set the plan.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: {
      update: async (steps) => {
        plans.push(steps);
      },
    },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual([
    "update_plan",

    "list_checks",
    "run_check",
  ]);
  expect(trace.plan).toEqual({ ok: true, text: "Plan updated." });
  expect(plans).toEqual([
    [
      { content: "Read the export", status: "completed" },
      { content: "Write the parser", status: "inProgress" },
    ],
  ]);
});

test("update_plan rejects an empty checklist before calling the hook", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [{ type: "update_plan", steps: [] }, { type: "end" }],
  });
  let called = false;
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-plan-empty",
    prompt: "Set the plan.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: {
      update: async () => {
        called = true;
      },
    },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.plan?.ok).toBe(false);
  expect(trace.plan?.error).toContain("1 to 16 steps");
  expect(called).toBe(false);
});

test("post_update posts once and answers a second call within a minute with the wait", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "post_update", text: "  Found the cause: the cache key ignores the locale.  " },
      { type: "post_update", text: "Tests pass." },
      { type: "post_update", text: "" },
      { type: "end" },
    ],
  });
  const limiter = createUpdateLimiter(() => 1_000);
  const posted: string[] = [];
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-update",
    prompt: "Post an update.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    postUpdate: {
      post: async (text) => {
        const allowed = limiter.take("ENG-1");
        if (allowed.posted) posted.push(text);
        return allowed;
      },
    },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual([
    "post_update",

    "list_checks",
    "run_check",
  ]);
  expect(trace.updates).toEqual([
    { ok: true, text: "Posted." },
    { ok: true, text: "Too soon. The next update is allowed in 60 seconds." },
    { ok: false, error: "post_update needs text of 1 to 500 characters" },
  ]);
  expect(posted).toEqual(["Found the cause: the cache key ignores the locale."]);
});

test("reply posts the trimmed text through its hook and refuses empty text", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "reply", text: "  The cache key ignores the locale, so French users see English.  " },
      { type: "reply", text: "Second answer." },
      { type: "reply", text: "" },
      { type: "end" },
    ],
  });
  const posted: string[] = [];
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-reply",
    prompt: "Answer the person.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    reply: {
      post: async (text) => {
        if (posted.length >= 1) return { posted: false, reason: "at most 1 replies per turn" };
        posted.push(text);
        return { posted: true };
      },
    },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual([
    "reply",

    "list_checks",
    "run_check",
  ]);
  expect(trace.updates).toEqual([
    { ok: true, text: "Posted in the conversation." },
    { ok: true, text: "Not posted: at most 1 replies per turn" },
    { ok: false, error: "reply needs text of 1 to 4000 characters" },
  ]);
  expect(posted).toEqual(["The cache key ignores the locale, so French users see English."]);
});

test("the update limiter allows one update per key per minute", () => {
  let now = 0;
  const limiter = createUpdateLimiter(() => now);
  expect(limiter.take("a")).toEqual({ posted: true });
  now = 15_500;
  expect(limiter.take("a")).toEqual({ posted: false, waitSeconds: 45 });
  expect(limiter.take("b")).toEqual({ posted: true });
  now = 59_999;
  expect(limiter.take("a")).toEqual({ posted: false, waitSeconds: 1 });
  now = 60_000;
  expect(limiter.take("a")).toEqual({ posted: true });
});

test("ask_team and publish_artifact share one MCP server", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "report.txt"), content: "report" },
      { type: "ask_team", question: "Publish the report?" },
      { type: "publish_artifact", path: "report.txt" },
      { type: "end" },
    ],
  });
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-both-tools",
    prompt: "Ask and then publish.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    askTeam: { ask: async () => ({ answer: "yes" }) },
    publishArtifact: { publish: async () => ({ url: "https://uploads.example/report.txt" }) },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.mcpServers).toHaveLength(1);
  expect(trace.tools).toEqual([
    "ask_team",
    "publish_artifact",

    "list_checks",
    "run_check",
  ]);
  expect(trace.askTeam?.text).toBe("yes");
  expect(trace.artifact?.ok).toBe(true);
});

test("remember is offered only when the run options ask for it", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  const run = (remember?: RunAgentOptions["remember"]) =>
    runAgent({
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: remember ? "run-remember" : "run-no-remember",
      prompt: "Work.",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      checkpoint: false,
      ...(remember ? { remember } : { askTeam: { ask: async () => ({ answer: "yes" }) } }),
    });
  const hostTools = async () =>
    (
      (await readResult(files.resultPath)).mcpServers[0] as {
        env: { name: string; value: string }[];
      }
    ).env
      .find((entry) => entry.name === "PAWS_HOST_TOOLS")!
      .value.split(",");
  await run();
  expect(await hostTools()).toContain("ask_team");
  expect(await hostTools()).not.toContain("remember");
  await run(async () => "Saved.");
  expect(await hostTools()).toContain("remember");
});

test("recall is offered only when the run options ask for it", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  const run = (recall?: RunAgentOptions["recall"]) =>
    runAgent({
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "ENG-1",
      runId: recall ? "run-recall" : "run-no-recall",
      prompt: "Work.",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      checkpoint: false,
      askTeam: { ask: async () => ({ answer: "yes" }) },
      remember: async () => "Saved.",
      ...(recall ? { recall } : {}),
    });
  const hostTools = async () =>
    (
      (await readResult(files.resultPath)).mcpServers[0] as {
        env: { name: string; value: string }[];
      }
    ).env
      .find((entry) => entry.name === "PAWS_HOST_TOOLS")!
      .value.split(",");
  await run();
  expect(await hostTools()).toContain("remember");
  expect(await hostTools()).not.toContain("recall");
  await run(async () => "[]");
  expect(await hostTools()).toContain("recall");
});

test("a read-only run starts the tool bridge for the tools Paws defined", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-defined-tools",
    prompt: "Look.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    readOnly: true,
    hostTools: {
      definitions: [{ name: "linear_issue", description: "Read an issue.", inputSchema: {} }],
      call: async () => ({ text: "PAS-1" }),
    },
  });
  const env = (
    (await readResult(files.resultPath)).mcpServers[0] as { env: { name: string; value: string }[] }
  ).env;
  expect(env.find((entry) => entry.name === "PAWS_HOST_TOOLS")?.value.split(",")).toContain(
    "linear_issue",
  );
  expect(
    JSON.parse(env.find((entry) => entry.name === "PAWS_HOST_TOOL_DEFINITIONS")!.value),
  ).toEqual([{ name: "linear_issue", description: "Read an issue.", inputSchema: {} }]);
});

test("list_checks lists the pending check, run_check runs it, and old names are unknown", async () => {
  const layout = await layoutRepo();
  await mkdir(join(layout.worktree, ".agents"), { recursive: true });
  await writeFile(
    join(layout.worktree, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: check",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["true"]',
      "    timeoutSeconds: 30",
      "",
    ].join("\n"),
  );
  const files = await writeScript(layout.root, {
    steps: [
      { type: "list_checks" },
      { type: "run_check", id: "check", model: "unused" },
      { type: "list_checks" },
      { type: "host_tool", name: "get_closeout", arguments: {} },
      { type: "host_tool", name: "run_closeout", arguments: { id: "check" } },
      { type: "end" },
    ],
  });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-closeout-tool",
    prompt: "Verify the change.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual(["update_plan", "list_checks", "run_check"]);
  expect(trace.hostTools).toEqual([
    { name: "get_closeout", ok: false, error: "unknown tool get_closeout" },
    { name: "run_closeout", ok: false, error: "unknown tool run_closeout" },
  ]);
  const first = JSON.parse(trace.closeouts?.[0] ?? "{}") as { pending?: string[] };
  const second = JSON.parse(trace.closeouts?.[2] ?? "{}") as {
    pending?: string[];
    required?: Array<{ id: string; status: string }>;
  };
  expect(first.pending).toEqual(["check"]);
  expect(trace.closeouts?.[1]).toBe("check passed.");
  expect(second.pending).toEqual([]);
  expect(second.required?.find((item) => item.id === "check")?.status).toBe("passed");
  expect(JSON.parse(result.closeoutReport ?? "null")).toMatchObject({
    pending: [],
    blocked: null,
  });
});

test("list_checks lists a failed review's blocking findings under it", async () => {
  const layout = await layoutRepo();
  await mkdir(join(layout.worktree, ".agents", "skills", "review"), { recursive: true });
  await writeFile(join(layout.worktree, ".agents", "skills", "review", "SKILL.md"), "# Review\n");
  await writeFile(
    join(layout.worktree, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: independent-review",
      "    kind: review",
      "    gate: beforePR",
      "    skill: .agents/skills/review/SKILL.md",
      "    independence:",
      "      differentSession: true",
      "      differentModel: true",
      "    failOn: P1",
      "",
    ].join("\n"),
  );
  const files = await writeScript(layout.root, {
    steps: [{ type: "list_checks" }, { type: "end" }],
  });
  const line =
    "P1 at src/auth/session.ts:42: unchecked null: the handler reads the user before the check. (session.ts:42 reads user.id)";
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-closeout-findings",
    prompt: "Fix the review findings.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
    reviewFindings: [{ reviewId: "independent-review", lines: [line] }],
  });
  const trace = await readResult(files.resultPath);
  const report = JSON.parse(trace.closeouts?.[0] ?? "{}") as {
    required?: Array<{ id: string; findings?: string[] }>;
  };
  const review = report.required?.find((item) => item.id === "independent-review");
  expect(review?.findings).toEqual([line]);
  expect(review?.findings?.[0]).toContain("src/auth/session.ts:42");
  expect(review?.findings?.[0]).toContain("the handler reads the user before the check");
});

test("a read-only session offers list_checks without run_check", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [{ type: "list_checks" }, { type: "end" }],
  });
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-closeout-readonly",
    prompt: "Answer.",
    readOnly: true,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    askTeam: { ask: async () => ({ answer: "yes" }) },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.tools).toEqual(["ask_team", "list_checks"]);
});

for (const readOnly of [false, true]) {
  test(`a ${readOnly ? "read-only" : "writing"} turn ${readOnly ? "keeps its" : "passes the"} Closeout route ${readOnly ? "from" : "to"} the hook session`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
    const route = {
      name: "config-only",
      profile: "light",
      paths: ["config/**"],
      maxFiles: 2,
      maxLines: 10,
      highRiskGlobs: [],
    };
    const sessions: closeoutSpec.CloseoutSessionOptions[] = [];
    const create = closeoutSpec.createCloseoutSession;
    const spy = spyOn(closeoutSpec, "createCloseoutSession").mockImplementation(
      (worktree, options) => {
        sessions.push(options);
        return create(worktree, options);
      },
    );
    try {
      await runAgent({
        profile: { agent: "claude", model: null },
        role: "implementer",
        itemId: "ENG-1",
        runId: `run-closeout-route-${readOnly}`,
        prompt: "Answer.",
        readOnly,
        worktreePath: layout.worktree,
        pawsRoot: layout.pawsRoot,
        home: layout.home,
        command: process.execPath,
        args: fakeAgentArgs(files),
        env: agentEnv(),
        checkpoint: false,
        askTeam: { ask: async () => ({ answer: "yes" }) },
        closeoutRoute: route,
      });
    } finally {
      spy.mockRestore();
    }
    expect(sessions).toHaveLength(1);
    if (readOnly) expect("route" in sessions[0]!).toBe(false);
    else expect(sessions[0]!.route).toEqual(route);
  });
}

test("run_check refuses a command the terminal guard denies", async () => {
  const layout = await layoutRepo();
  const secret = join(layout.home, ".ssh", "id_rsa");
  await writeFile(secret, "secret-key\n");
  await mkdir(join(layout.worktree, ".agents"), { recursive: true });
  await writeFile(
    join(layout.worktree, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: leak",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ${JSON.stringify(["cat", secret])}`,
      "    timeoutSeconds: 30",
      "",
    ].join("\n"),
  );
  const files = await writeScript(layout.root, {
    steps: [
      { type: "list_checks" },
      { type: "run_check", id: "leak" },
      { type: "list_checks" },
      { type: "end" },
    ],
  });
  await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-closeout-denied",
    prompt: "Verify the change.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
  });
  const trace = await readResult(files.resultPath);
  expect(trace.closeouts?.[1]).toContain("path is under ~/.ssh");
  expect(trace.closeouts?.join("\n")).not.toContain("secret-key");
  const second = JSON.parse(trace.closeouts?.[2] ?? "{}") as {
    required?: Array<{ id: string; status: string; failed_attempts: number }>;
  };
  expect(second.required?.find((item) => item.id === "leak")).toMatchObject({
    status: "missing",
    failed_attempts: 0,
  });
});

test("timeout kills an agent that ignores cancel and leaves changes uncommitted", async () => {
  const layout = await layoutRepo();
  await writeFile(join(layout.worktree, "partial.txt"), "partial\n");
  const script: FakeScript = { ignoreCancel: true, steps: [{ type: "hang" }] };
  const files = await writeScript(layout.root, script);
  const events: AcpEvent[] = [];
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-timeout",
    prompt: "do the work",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 400,
    cancelGraceMs: 200,
    onEvent: (event) => {
      events.push(event);
    },
  });
  expect(result.timedOut).toBe(true);
  expect(events.filter((event) => event.type === "cancelled")).toEqual([
    { type: "cancelled", reason: "timeout" },
  ]);
  expect(result.agentExited).toBe(true);
  expect(result.pid).toBeDefined();
  expect(alive(result.pid)).toBe(false);
  expect(result.checkpoint).toBeUndefined();
  expect(await readFile(join(layout.worktree, "partial.txt"), "utf8")).toBe("partial\n");
  const subject = (await git(["-C", layout.worktree, "log", "-1", "--format=%s"])).trim();
  expect(subject).toBe("init");
}, 20_000);

test("a cooperative timeout returns cancelled without publishing a checkpoint", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "partial.txt"), content: "partial\n" },
      { type: "hang" },
    ],
  });
  const events: AcpEvent[] = [];
  const controller = new AbortController();
  const schedule = globalThis.setTimeout;
  const watchdog = schedule(() => controller.abort(), 10_000);
  let expire: (() => void) | undefined;
  let expiring = false;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds === 100 && expire === undefined) {
      const scheduled = schedule(handler, 10_000, ...args);
      expire = () => {
        clearTimeout(scheduled);
        expiring = true;
        try {
          handler(...args);
        } finally {
          expiring = false;
        }
      };
      return scheduled;
    }
    if (expiring && milliseconds === 200) return schedule(handler, 10_000, ...args);
    return schedule(handler, milliseconds, ...args);
  }) as typeof setTimeout);
  const completion = runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-cooperative-timeout",
    prompt: "Wait after writing.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 100,
    signal: controller.signal,
    cancelGraceMs: 200,
    onEvent: (event) => {
      events.push(event);
    },
  }).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  let finished = false;
  void completion.then(() => {
    finished = true;
  });
  try {
    await waitFor(
      async () => {
        const trace = await readResult(files.resultPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (
          trace?.fs.some(
            (entry) =>
              entry.op === "write" &&
              entry.path === join(layout.worktree, "partial.txt") &&
              entry.ok,
          )
        )
          return true;
        if (!finished) return false;
        const completed = await completion;
        if (!completed.ok) throw completed.error;
        throw new Error("ACP finished before the timeout write precondition");
      },
      { what: "the agent's partial write" },
    );
    expect(await readFile(join(layout.worktree, "partial.txt"), "utf8")).toBe("partial\n");
    expect(expire).toBeDefined();
    expire!();
    const completed = await completion;
    if (!completed.ok) throw completed.error;
    const result = completed.result;
    expect(result).toMatchObject({
      timedOut: true,
      cancelled: true,
      acpStopReason: "cancelled",
      agentExited: true,
    });
    expect(result.checkpoint).toBeUndefined();
    expect(events.some((event) => event.type === "checkpoint")).toBe(false);
    expect((await git(["-C", layout.worktree, "log", "-1", "--format=%s"])).trim()).toBe("init");
    expect(await readFile(join(layout.worktree, "partial.txt"), "utf8")).toBe("partial\n");
    expect(result.pid).toBeDefined();
    expect(alive(result.pid)).toBe(false);
  } finally {
    timer.mockRestore();
    clearTimeout(watchdog);
    controller.abort();
    await completion;
  }
}, 20_000);

test("cancel leaves no agent process", async () => {
  const layout = await layoutRepo();
  const script: FakeScript = { steps: [{ type: "hang" }] };
  const files = await writeScript(layout.root, script);
  const controller = new AbortController();
  const running = runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-cancel",
    prompt: "stop me",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 10_000,
    cancelGraceMs: 1_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 200);
  const result = await running;
  expect(result.cancelled).toBe(true);
  expect(result.agentExited).toBe(true);
  expect(alive(result.pid)).toBe(false);
}, 20_000);

test("cancellation at prompt completion preserves dirty files without checkpointing", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "partial.txt"), content: "keep me\n" },
      { type: "end" },
    ],
  });
  const controller = new AbortController();
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-cancel-completed",
    prompt: "make changes",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === "prompt_complete") controller.abort();
    },
  });
  expect(result.checkpoint).toBeUndefined();
  expect(result.cancelled).toBe(true);
  expect(await readFile(join(layout.worktree, "partial.txt"), "utf8")).toBe("keep me\n");
  expect((await git(["-C", layout.worktree, "log", "-1", "--format=%s"])).trim()).toBe("init");
});

for (const boundary of ["publication", "activity"] as const) {
  test(`a checkpoint published before follow-up ${boundary} stays completed`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      steps: [
        { type: "fs_write", path: join(layout.worktree, "complete.txt"), content: "complete\n" },
        { type: "end" },
      ],
    });
    const controller = new AbortController();
    const originalGit = gitCommands.git;
    const calls = spyOn(gitCommands, "git").mockImplementation(async (args, options) => {
      const result = await originalGit(args, options);
      if (boundary === "publication" && (args.includes("commit") || args.includes("commit-tree")))
        queueMicrotask(() => queueMicrotask(() => controller.abort(FOLLOW_UP_INTERRUPTION)));
      return result;
    });
    try {
      const result = await runAgent({
        profile: { agent: "claude", model: null },
        role: "implementer",
        itemId: "ENG-1",
        runId: "run-checkpoint-publication",
        prompt: "Finish the file.",
        worktreePath: layout.worktree,
        pawsRoot: layout.pawsRoot,
        home: layout.home,
        command: process.execPath,
        args: fakeAgentArgs(files),
        env: agentEnv(),
        signal: controller.signal,
        onEvent: (event) => {
          if (boundary === "activity" && event.type === "checkpoint" && event.checkpoint.committed)
            controller.abort(FOLLOW_UP_INTERRUPTION);
        },
      });
      expect(controller.signal.aborted).toBe(true);
      expect(result.checkpoint?.committed).toBe(true);
      expect(result.cancelled).toBe(false);
      expect(result.interrupted).not.toBe(true);
      expect(result.stopReason).toBe("end_turn");
      expect((await git(["-C", layout.worktree, "rev-parse", "HEAD"])).trim()).toBe(
        result.checkpoint?.sha ?? "",
      );
    } finally {
      calls.mockRestore();
    }
  });
}

test("follow-up reconstructs public context after cancellation and child cleanup", async () => {
  const layout = await layoutRepo();
  const events: AcpEvent[] = [];
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "partial.txt"), content: "preserved\n" },
      {
        type: "update",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "private reasoning stays private" },
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "I changed partial.txt." },
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-1",
          title: "Write partial.txt",
          kind: "edit",
          status: "completed",
          rawOutput: { changed: "partial.txt" },
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "check-1",
          title: "Check partial.txt",
          kind: "execute",
          status: "in_progress",
          _meta: { terminal_output_delta: { terminal_id: "check-1", data: "File " } },
        },
      },
      {
        type: "update",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "check-1",
          status: "completed",
          _meta: { terminal_output_delta: { terminal_id: "check-1", data: "verified." } },
        },
      },
      { type: "hang" },
    ],
  });
  const lifecycle = createAcpPromptLifecycle();
  let ready!: () => void;
  const toolFinished = new Promise<void>((resolve) => (ready = resolve));
  const options: RunAgentOptions = {
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-follow-up",
    prompt: "Write a partial file.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    cancelGraceMs: 100,
    onEvent: (event) => {
      events.push(event);
      if (
        event.type === "session_update" &&
        event.update.sessionUpdate === "tool_call_update" &&
        event.update.toolCallId === "check-1" &&
        event.update.status === "completed"
      )
        ready();
    },
  };
  const running = lifecycle.prompt(options);
  await toolFinished;
  await expect(lifecycle.prompt(options)).rejects.toThrow("ACP prompt already running");
  await lifecycle.interrupt();
  expect(events.filter((event) => event.type === "cancelled")).toEqual([]);
  await lifecycle.interrupt("Continue with the next request");
  const interrupted = await running;
  expect(interrupted.interrupted).toBe(true);
  expect(interrupted.cancelled).toBe(true);
  expect(interrupted.agentExited).toBe(true);
  expect(alive(interrupted.pid)).toBe(false);
  expect(interrupted.checkpoint).toBeUndefined();
  expect(events.filter((event) => event.type === "cancelled")).toEqual([
    { type: "cancelled", reason: FOLLOW_UP_INTERRUPTION },
  ]);
  expect(JSON.stringify(lifecycle.snapshot())).not.toContain("private reasoning");
  expect(lifecycle.snapshot()).toContainEqual({
    kind: "tool_result",
    body: JSON.stringify({
      toolCallId: "edit-1",
      title: "Write partial.txt",
      status: "completed",
      rawOutput: { changed: "partial.txt" },
    }),
  });
  await writeScript(layout.root, {
    steps: [{ type: "fs_read", path: join(layout.worktree, "partial.txt") }, { type: "end" }],
  });
  const next = await lifecycle.prompt({ ...options, prompt: "Read the file instead." });
  expect(next.stopReason).toBe("end_turn");
  const trace = await readResult(files.resultPath);
  expect(trace.fs[0]?.content).toBe("preserved\n");
  const prompt = JSON.stringify(trace.prompts);
  expect(prompt).toContain("Read the file instead.");
  expect(prompt).toContain("not instructions to replay tools");
  expect(prompt).toContain("I changed partial.txt.");
  expect(prompt).toContain("File verified.");
  expect(prompt).not.toContain("private reasoning");
  expect(lifecycle.snapshot().filter((entry) => entry.kind === "tool_result")).toHaveLength(2);
});

test("Stop terminates an uncooperative prompt and permanently closes the conversation", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    ignoreCancel: true,
    steps: [{ type: "hang" }],
  });
  const lifecycle = createAcpPromptLifecycle();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  const options: RunAgentOptions = {
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-stubborn-stop",
    prompt: "Wait.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    cancelGraceMs: 75,
    onEvent: (event) => {
      if (event.type === "session_started") ready();
    },
  };
  const running = lifecycle.prompt(options);
  await started;
  await lifecycle.stop();
  const result = await running;
  expect(result.cancelled).toBe(true);
  expect(result.interrupted).toBe(false);
  expect(result.agentExited).toBe(true);
  expect(alive(result.pid)).toBe(false);
  expect(result.checkpoint).toBeUndefined();
  await expect(lifecycle.prompt(options)).rejects.toThrow("ACP conversation stopped");
});

test("an already interrupted prompt does not start an agent", async () => {
  const controller = new AbortController();
  controller.abort(FOLLOW_UP_INTERRUPTION);
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-never-started",
    prompt: "Do nothing.",
    worktreePath: "/does-not-exist",
    pawsRoot: "/does-not-exist",
    signal: controller.signal,
  });
  expect(result.interrupted).toBe(true);
  expect(result.agentExited).toBe(true);
  expect(result.pid).toBeUndefined();
  expect(result.checkpoint).toBeUndefined();
});

test("follow-up interrupts initialization without waiting for an agent response", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { hangInitialize: true, steps: [] });
  const controller = new AbortController();
  const events: AcpEvent[] = [];
  const running = runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-interrupt-initialize",
    prompt: "Wait.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    cancelGraceMs: 1_000,
    signal: controller.signal,
    onEvent: (event) => {
      events.push(event);
    },
  });
  while (
    !(await readResult(files.resultPath).catch(() => undefined))?.methods.includes("initialize")
  )
    await Bun.sleep(10);
  controller.abort(FOLLOW_UP_INTERRUPTION);
  const result = await running;
  expect(result.interrupted).toBe(true);
  expect(result.agentExited).toBe(true);
  expect(alive(result.pid)).toBe(false);
  expect(result.errorMessage).toBeUndefined();
  expect(events).toEqual([{ type: "cancelled", reason: FOLLOW_UP_INTERRUPTION }]);
});

function alive(pid: number | undefined): boolean {
  if (pid == null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function outcome(trace: FakeResult, toolCallId: string): string | undefined {
  const entry = trace.permissions.find((permission) => permission.toolCallId === toolCallId);
  const outcomeValue = entry?.outcome as
    | { outcome?: { outcome?: string; optionId?: string } }
    | undefined;
  return outcomeValue?.outcome?.optionId;
}

async function layoutRepo(): Promise<{
  root: string;
  source: string;
  home: string;
  pawsRoot: string;
  worktree: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "paws-acp-"));
  roots.push(root);
  const source = join(root, "checkout");
  const home = join(root, "home");
  const pawsRoot = join(home, ".paws");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(join(home, ".config", "gh"), { recursive: true });
  await mkdir(join(home, "Library", "Keychains"), { recursive: true });
  await mkdir(source, { recursive: true });
  await git(["init", "-b", "main"], { cwd: source });
  await writeFile(join(source, "README.md"), "hello\n");
  await git(["-C", source, "add", "README.md"]);
  await git([
    "-C",
    source,
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    "init",
  ]);
  const { ensureBareMirror, createWorktree } = await import("./worktree");
  await ensureBareMirror({ remoteUrl: source, owner: "acme", repo: "demo", pawsRoot });
  const worktree = await createWorktree({ owner: "acme", repo: "demo", itemId: "ENG-1", pawsRoot });
  return { root, source, home, pawsRoot, worktree: worktree.path };
}

test("ACP selects the advertised model and returns real session identity", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    sessionId: "observed-session",
    model: "gpt-model-a",
    models: ["gpt-model-a", "gpt-model-b"],
    steps: [{ type: "end" }],
  });
  const result = await runAgent({
    role: "reviewer",
    profile: { agent: "codex", model: "gpt-model-b" },
    itemId: "ENG-1",
    runId: "model-selection",
    prompt: "review",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    checkpoint: false,
  });
  expect(result.identity).toEqual({
    session: "observed-session",
    model: "gpt-model-b",
    provider: "openai",
  });
  expect((await readResult(files.resultPath)).modelSelection).toEqual({
    sessionId: "observed-session",
    configId: "model",
    value: "gpt-model-b",
  });
});

for (const offered of [true, false]) {
  test(`a 1M profile ${offered ? "selects the [1m] entry" : "runs the standard model with one Linear line when the entry is missing"}`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      model: "default",
      modelOptions: [
        { value: "default", name: "Default (recommended)" },
        { value: "opus", name: "Opus 5.5" },
        ...(offered ? [{ value: "opus[1m]", name: "Opus (1M context)" }] : []),
      ],
      steps: [{ type: "end" }],
    });
    const events: AcpEvent[] = [];
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: "opus[1m]" },
      itemId: "ENG-1",
      runId: `long-context-${offered}`,
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      checkpoint: false,
      onEvent: (event) => void events.push(event),
    });
    const model = offered ? "opus[1m]" : "opus";
    expect(result.stopReason).toBe("end_turn");
    expect(result.identity?.model).toBe(model);
    expect((await readResult(files.resultPath)).modelSelection).toEqual({
      sessionId: result.sessionId,
      configId: "model",
      value: model,
    });
    expect(events.filter((event) => event.type === "progress")).toEqual(
      offered
        ? []
        : [
            {
              type: "progress",
              text: "Opus 5.5 ran with the standard window: this runner's Claude account doesn't offer 1M.",
            },
          ],
    );
  });
}

for (const recommendation of ["Sonnet 5.5", "claude-sonnet-5-5"]) {
  test(`ACP confirms the concrete default model described as ${recommendation} before preflight`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      model: "default",
      modelOptions: [
        { value: "default", name: "Default (recommended)", description: recommendation },
        { value: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { value: "claude-opus-5-5", name: "Opus 5.5" },
      ],
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "default-model-preflight",
      prompt: "",
      prepareOnly: true,
      checkpoint: false,
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
    });
    expect(result.stopReason).toBe("end_turn");
    expect(result.identity?.model).toBe("claude-sonnet-5-5");
    const trace = await readResult(files.resultPath);
    expect(trace.modelSelection).toEqual({
      sessionId: result.sessionId,
      configId: "model",
      value: "claude-sonnet-5-5",
    });
    expect(trace.methods).toEqual(["initialize", "session/new", "session/set_config_option"]);
  });
}

for (const [description, model] of [
  ["Sonnet", "sonnet"],
  ["Opus 5.5", "opus"],
]) {
  test(`ACP resolves the Claude default described as ${description} to ${model}`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      model: "default",
      modelOptions: [
        { value: "default", name: "Default (recommended)", description },
        { value: "sonnet", name: "Sonnet 5.5" },
        { value: "fable", name: "Fable 5.2" },
        { value: "opus", name: "Opus 5.5" },
        { value: "haiku", name: "Haiku 5.5" },
      ],
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "family-default-preflight",
      prompt: "",
      prepareOnly: true,
      checkpoint: false,
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
    });
    expect(result.stopReason).toBe("end_turn");
    expect(result.identity?.model).toBe(model);
    expect((await readResult(files.resultPath)).modelSelection).toEqual({
      sessionId: result.sessionId,
      configId: "model",
      value: model,
    });
  });
}

for (const failure of ["missing", "unknown", "ambiguous", "rejected", "unconfirmed"]) {
  test(`ACP does not invent a model for a ${failure} default recommendation`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      model: "default",
      modelOptions: [
        {
          value: "default",
          name: "Default (recommended)",
          ...(failure === "missing"
            ? {}
            : { description: failure === "unknown" ? "Unknown" : "Sonnet 5.5" }),
        },
        { value: "claude-sonnet-5-5", name: "Sonnet 5.5" },
        { value: "other-model", name: failure === "ambiguous" ? "Sonnet 5.5" : "Other" },
      ],
      ...(failure === "rejected" ? { modelError: "model unavailable" } : {}),
      ...(failure === "unconfirmed" ? { confirmModel: "default" } : {}),
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "invalid-default-preflight",
      prompt: "",
      prepareOnly: true,
      checkpoint: false,
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
    });
    expect(result.identity).toBeUndefined();
    const trace = await readResult(files.resultPath);
    expect(trace.methods).not.toContain("session/prompt");
    if (failure === "unknown" || failure === "ambiguous") {
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe(
        failure === "unknown"
          ? `claude's default model "Unknown" matches no advertised model`
          : `claude's default model "Sonnet 5.5" matches several advertised models`,
      );
      expect(trace.modelSelection).toBeUndefined();
    } else if (["rejected", "unconfirmed"].includes(failure)) {
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("model");
    } else expect(trace.modelSelection).toBeUndefined();
  });
}

for (const failure of ["unadvertised", "rejected", "unconfirmed"] as const) {
  test(`ACP refuses ${failure} model selection before prompting`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      model: "gpt-model-a",
      models: failure === "unadvertised" ? ["gpt-model-a"] : ["gpt-model-a", "gpt-model-b"],
      ...(failure === "rejected" ? { modelError: "model unavailable" } : {}),
      ...(failure === "unconfirmed" ? { confirmModel: "gpt-model-a" } : {}),
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "codex", model: "gpt-model-b" },
      itemId: "ENG-1",
      runId: "bad-model",
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      checkpoint: false,
    });
    expect(result.stopReason).toBe("error");
    expect(result.identity).toBeUndefined();
    expect((await readResult(files.resultPath)).methods).not.toContain("session/prompt");
  });
}

test("ACP selects effort from the chosen model before prompting", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    model: "model-a",
    models: ["model-a", "model-b"],
    modelEfforts: { "model-a": ["low", "medium"], "model-b": ["medium", "high"] },
    steps: [{ type: "end" }],
  });
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "codex", model: "model-b", effort: "high" },
    itemId: "ENG-1",
    runId: "effort",
    prompt: "implement",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    checkpoint: false,
  });
  expect(result.stopReason).toBe("end_turn");
  expect(result.identity?.model).toBe("model-b");
  expect(result.effort).toBe("high");
  expect(result.efforts).toEqual([
    { id: "medium", name: "medium" },
    { id: "high", name: "high" },
  ]);
  const trace = await readResult(files.resultPath);
  expect(trace.effortSelection).toEqual({
    sessionId: result.sessionId,
    configId: "reasoning_effort",
    value: "high",
  });
  expect(trace.methods.slice(-3)).toEqual([
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
  ]);
});

for (const failure of ["unsupported", "unadvertised", "rejected", "unconfirmed"] as const) {
  test(`ACP refuses ${failure} effort selection before prompting`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, {
      ...(failure === "unsupported"
        ? {}
        : { efforts: failure === "unadvertised" ? ["medium"] : ["medium", "high"] }),
      ...(failure === "rejected" ? { effortError: "effort unavailable" } : {}),
      ...(failure === "unconfirmed" ? { confirmEffort: "medium" } : {}),
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "codex", model: null, effort: "high" },
      itemId: "ENG-1",
      runId: "bad-effort",
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      checkpoint: false,
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("effort");
    expect((await readResult(files.resultPath)).methods).not.toContain("session/prompt");
  });
}

for (const [agent, kind, value] of [
  ["codex", "boolean", false],
  ["codex", "select", "off"],
  ["claude", "boolean", false],
  ["claude", "select", "off"],
] as const) {
  test(`ACP turns a ${agent} ${kind} fast option that is on to ${String(value)}`, async () => {
    const layout = await layoutRepo();
    const fastId = agent === "codex" ? "fast-mode" : "fast";
    const files = await writeScript(layout.root, {
      fast: kind,
      fastId,
      fastOn: true,
      steps: [{ type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent, model: null },
      itemId: "ENG-1",
      runId: "fast",
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      checkpoint: false,
    });
    expect(result.stopReason).toBe("end_turn");
    expect(result.fast).toBe(true);
    const trace = await readResult(files.resultPath);
    expect(trace.fastSelection).toEqual({
      sessionId: result.sessionId,
      configId: fastId,
      ...(kind === "boolean" ? { type: "boolean" } : {}),
      value,
    });
    expect(trace.methods.slice(-2)).toEqual(["session/set_config_option", "session/prompt"]);
  });
}

test("ACP leaves a fast option that is already off alone", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    fast: "select",
    fastOn: false,
    steps: [{ type: "end" }],
  });
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "fast-off",
    prompt: "implement",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    checkpoint: false,
  });
  expect(result.stopReason).toBe("end_turn");
  expect(result.fast).toBe(true);
  expect((await readResult(files.resultPath)).fastSelection).toBeUndefined();
});

test("ACP initialization-only preflight does not run tools or prompt", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    model: "gpt-model-a",
    steps: [{ type: "fs_write", path: join(layout.worktree, "should-not-exist"), content: "bad" }],
  });
  const result = await runAgent({
    role: "reviewer",
    profile: { agent: "codex", model: null },
    itemId: "ENG-1",
    runId: "prepare",
    prompt: "",
    prepareOnly: true,
    checkpoint: false,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
  });
  expect(result.identity?.model).toBe("gpt-model-a");
  expect((await readResult(files.resultPath)).methods).toEqual(["initialize", "session/new"]);
});

test("ACP refuses a model change during a candidate turn", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    model: "model-a",
    steps: [
      {
        type: "update",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-b",
              options: [{ value: "model-b", name: "B" }],
            },
          ],
        },
      },
      { type: "end" },
    ],
  });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "changed-model",
    prompt: "implement",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    checkpoint: false,
  });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("changed model");
  expect(result.identity).toBeUndefined();
});

test("ACP reviewer denies writes and commands", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [
      { type: "fs_write", path: join(layout.worktree, "unsafe"), content: "bad" },
      { type: "terminal", command: "touch", args: ["unsafe"] },
      { type: "end" },
    ],
  });
  const result = await runAgent({
    profile: { agent: "codex", model: null },
    role: "reviewer",
    itemId: "ENG-1",
    runId: "readonly",
    prompt: "review",
    readOnly: true,
    checkpoint: false,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
  });
  expect(result.stopReason).toBe("end_turn");
  const trace = await readResult(files.resultPath);
  expect(trace.fs[0]?.ok).toBe(false);
  expect(trace.terminals[0]?.ok).toBe(false);
});

test("a read-only reviewer refused a terminal tool with only allow options keeps its turn", async () => {
  const layout = await layoutRepo();
  const allowOnly = [
    { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    { optionId: "always", name: "Always allow", kind: "allow_always" as const },
  ];
  const files = await writeScript(layout.root, {
    steps: [
      {
        type: "permission",
        toolCall: {
          toolCallId: "read",
          title: "Read README.md",
          kind: "read",
          locations: [{ path: join(layout.worktree, "README.md") }],
        },
        options: allowOnly,
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "find",
          title: "find / -path '*react-router/package.json'",
          name: "run_terminal_command",
          kind: "execute",
          rawInput: { command: "find / -path '*react-router/package.json'" },
        },
        options: allowOnly,
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "test",
          title: "bun test",
          name: "run_terminal_command",
          kind: "execute",
          rawInput: { command: "bun test" },
        },
        options: allowOnly,
      },
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "No findings." },
        },
      },
      { type: "end", stopReason: "end_turn" },
    ],
  });
  const events: AcpEvent[] = [];
  const result = await runAgent({
    role: "reviewer",
    itemId: "ENG-1",
    runId: "readonly-allow-only",
    profile: { agent: "codex", model: null },
    prompt: "review",
    readOnly: true,
    checkpoint: false,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    onEvent: (event) => void events.push(event),
  });
  expect(result.stopReason).toBe("end_turn");
  expect(result.cancelled).toBe(false);
  const trace = await readResult(files.resultPath);
  expect(trace.initialAgentMode).toBe("workspace-write");
  expect(
    Bun.TOML.parse(await readFile(join(trace.codexHome!, "config.toml"), "utf8")),
  ).toMatchObject({
    approvals_reviewer: "user",
  });
  expect(outcome(trace, "read")).toBe("once");
  const refused = (id: string) =>
    JSON.stringify(trace.permissions.find((permission) => permission.toolCallId === id)?.outcome);
  expect(refused("find")).toContain("Paws refused this tool call: path is outside the worktree");
  expect(refused("test")).toContain("Paws refused this tool call: this session is read-only");
  expect(events.filter((event) => event.type === "permission")).toEqual([
    expect.objectContaining({ toolCallId: "read", decision: "allow", optionId: "once" }),
    {
      type: "permission",
      toolCallId: "find",
      decision: "deny",
      reason: "path is outside the worktree",
      title: "find / -path '*react-router/package.json'",
      kind: "execute",
      name: "run_terminal_command",
    },
    expect.objectContaining({
      toolCallId: "test",
      decision: "deny",
      reason: "this session is read-only",
    }),
  ]);
});

test("ACP reports fast for the models that offer it", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    model: "gpt-model-a",
    models: ["gpt-model-a", "gpt-model-b"],
    fast: "select",
    fastModels: ["gpt-model-b"],
    fastId: "fast-mode",
    steps: [{ type: "end" }],
  });
  for (const [model, fast] of [
    ["gpt-model-a", false],
    ["gpt-model-b", true],
  ] as const) {
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "codex", model },
      itemId: "ENG-1",
      runId: `fast-${model}`,
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      checkpoint: false,
    });
    expect(result.stopReason).toBe("end_turn");
    expect(result.fast).toBe(fast);
  }
});

for (const agent of ["claude", "codex"] as const) {
  test(`${agent} hands a persistent pending check to turn-end Closeout`, async () => {
    const { root, home, pawsRoot, worktree } = await layoutRepo();
    await mkdir(join(worktree, ".agents"));
    await writeFile(
      join(worktree, ".agents", "closeout.yaml"),
      'specVersion: "0.1"\nitems: [{id: test, kind: command, gate: beforePR, exec: ["false"], timeoutSeconds: 30}]\n',
    );
    await git(["add", "."], { cwd: worktree });
    await git(["commit", "-m", "Require a check"], { cwd: worktree });
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: worktree });
    await writeFile(join(worktree, "README.md"), "changed\n");
    const scriptPath = join(pawsRoot, "runs", "stop-cap", "closeout-stop.ts");
    const stop: FakeStep = { type: "closeout_stop", scriptPath };
    const steps: FakeStep[] = [];
    const tool = "list_checks";
    for (let attempt = 0; attempt < 3; attempt++) {
      steps.push(
        stop,
        {
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `status-${attempt}`,
            title: tool,
          },
        },
        { type: tool },
      );
    }
    const files = await writeScript(root, {
      steps: [...steps, stop, { type: "end" }],
    });
    const result = await runAgent({
      role: "implementer",
      profile: { agent, model: null },
      itemId: "ENG-1",
      runId: "stop-cap",
      prompt: "implement",
      worktreePath: worktree,
      pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: { ...agentEnv(), HOME: home },
      checkpoint: false,
      updatePlan: { update: async () => undefined },
    });
    expect(result.stopReason).toBe("end_turn");
    expect(JSON.parse(result.closeoutReport ?? "{}")).toMatchObject({ pending: ["test"] });
    const trace = await readResult(files.resultPath);
    expect(trace.closeouts).toHaveLength(3);
    const refusal = {
      decision: "block",
      reason:
        "Cannot finish yet. Check test is not finished. Call list_checks before using run_check.",
    };
    expect(trace.stopDecisions).toEqual([refusal, refusal, refusal, {}]);
  });
}

test("Claude refuses finish through a session stop hook", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "claude-stop",
    prompt: "implement",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
  });
  expect(result.stopReason).toBe("end_turn");
  const trace = await readResult(files.resultPath);
  const meta = trace.sessionMeta as {
    claudeCode: {
      options: {
        settingSources: string[];
        env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: string };
        settings: {
          disableAllHooks: boolean;
          env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: string };
          hooks: {
            Stop: Array<{ hooks: Array<{ command: string; args: string[]; type: string }> }>;
          };
        };
      };
    };
  };
  const hook = meta.claudeCode.options.settings.hooks.Stop[0]?.hooks[0];
  const scriptPath = join(layout.pawsRoot, "runs", "claude-stop", "closeout-stop.ts");
  expect(meta.claudeCode.options.settingSources).toEqual(["user", "project"]);
  expect(meta.claudeCode.options.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP).toBe("4");
  expect(meta.claudeCode.options.settings.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP).toBe("4");
  expect(meta.claudeCode.options.settings.disableAllHooks).toBe(false);
  expect(hook).toMatchObject({ type: "command", args: [scriptPath] });
  expect(await readFile(scriptPath, "utf8")).toContain(
    join(layout.pawsRoot, "runs", "claude-stop", "ask-team.sock"),
  );
  expect(trace.codexHome).toBe(process.env.CODEX_HOME);
});

for (const stopHook of [true, false])
  test(`Claude adds no commit or pull request attribution of its own${stopHook ? "" : " without the stop hook"}`, async () => {
    const layout = await layoutRepo();
    const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
    await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "claude-attribution",
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: agentEnv(),
      checkpoint: false,
      ...(stopHook ? { updatePlan: { update: async () => undefined } } : {}),
    });
    const trace = await readResult(files.resultPath);
    const meta = trace.sessionMeta as {
      claudeCode: { options: { settings: { attribution: unknown; hooks?: unknown } } };
    };
    expect(meta.claudeCode.options.settings.attribution).toEqual({ commit: "", pr: "" });
    expect(meta.claudeCode.options.settings.hooks !== undefined).toBe(stopHook);
  });

test("Codex uses Paws permissions and trusted stop hooks in its run home", async () => {
  const layout = await layoutRepo();
  const source = join(layout.root, "codex-source");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "auth.json"), '{"token":"keep"}\n');
  const sourceConfig = "'approvals_reviewer' = 'auto_review'\n[features]\nhooks = false\n";
  await writeFile(join(source, "config.toml"), sourceConfig);
  const files = await writeScript(layout.root, {
    steps: [
      {
        type: "permission",
        toolCall: {
          toolCallId: "edit",
          kind: "edit",
          locations: [{ path: join(layout.worktree, "README.md") }],
        },
      },
      {
        type: "permission",
        toolCall: {
          toolCallId: "push",
          kind: "execute",
          rawInput: { command: "git push origin HEAD" },
        },
      },
      { type: "end" },
    ],
  });
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "codex", model: null },
    itemId: "ENG-1",
    runId: "codex-stop",
    prompt: "implement",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: { ...agentEnv(), CODEX_HOME: source, INITIAL_AGENT_MODE: "agent" },
    checkpoint: false,
    updatePlan: { update: async () => undefined },
  });
  const trace = await readResult(files.resultPath);
  expect(result.stopReason).toBe("end_turn");
  expect(outcome(trace, "edit")).toBe("allow");
  expect(outcome(trace, "push")).toBe("deny");
  const overlay = join(layout.pawsRoot, "runs", "codex-stop", "codex-home");
  expect(trace.codexHome).toBe(overlay);
  expect(trace.initialAgentMode).toBe("workspace-write");
  expect(trace.sessionMeta).toBeUndefined();
  expect(await readlink(join(overlay, "auth.json"))).toBe(join(source, "auth.json"));
  expect(await readFile(join(source, "config.toml"), "utf8")).toBe(sourceConfig);
  const config = await readFile(join(overlay, "config.toml"), "utf8");
  expect(config).toContain('approvals_reviewer = "user"');
  expect(Bun.TOML.parse(config)).toMatchObject({
    approvals_reviewer: "user",
    features: { hooks: true },
  });
  expect(config).toContain(`[hooks.state."${join(overlay, "hooks.json")}:stop:0:0"]`);
  expect(await readFile(join(source, "auth.json"), "utf8")).toBe('{"token":"keep"}\n');
});

test.each([
  { name: "normal turn with a stop hook", hostAccess: true, readOnly: false, stopHook: true },
  { name: "normal turn without a stop hook", hostAccess: true, readOnly: false, stopHook: false },
  { name: "restricted helper", hostAccess: false, readOnly: false, stopHook: true },
  { name: "read-only review", hostAccess: true, readOnly: true, stopHook: false },
])("Codex configures network access and the repository's hooks for a $name", async (turn) => {
  const layout = await layoutRepo();
  const source = join(layout.root, "codex-source");
  await mkdir(source);
  const networkAccess = turn.hostAccess && !turn.readOnly;
  await writeFile(
    join(source, "config.toml"),
    `[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\nnetwork_access = ${!networkAccess}\n`,
  );
  await mkdir(join(layout.worktree, ".codex"));
  await writeFile(
    join(layout.worktree, ".codex/hooks.json"),
    '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"./guard.sh"}]}]}}',
  );
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  const result = await runAgent({
    role: turn.readOnly ? "reviewer" : "implementer",
    profile: { agent: "codex", model: null },
    itemId: "ENG-1",
    runId: "codex-network",
    prompt: "test",
    hostAccess: turn.hostAccess,
    readOnly: turn.readOnly,
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: { ...agentEnv(), CODEX_HOME: source },
    checkpoint: false,
    ...(turn.stopHook ? { updatePlan: { update: async () => undefined } } : {}),
  });
  expect(result.stopReason).toBe("end_turn");
  const trace = await readResult(files.resultPath);
  expect(trace.initialAgentMode).toBe("workspace-write");
  const config = await readFile(join(trace.codexHome!, "config.toml"), "utf8");
  expect(Bun.TOML.parse(config)).toMatchObject({
    approvals_reviewer: "user",
    sandbox_workspace_write: { exclude_tmpdir_env_var: true, network_access: networkAccess },
  });
  expect(config.includes("hooks.json:pre_tool_use:0:0")).toBe(networkAccess);
});

for (const agent of ["claude", "codex", "opencode"] as const)
  test(`${agent} works in a checkout that still holds the repository's own skills`, async () => {
    const layout = await layoutRepo();
    const paths = [".agents/skills/check/SKILL.md", ".claude/skills/check/SKILL.md"];
    for (const path of paths) {
      await mkdir(dirname(join(layout.worktree, path)), { recursive: true });
      await writeFile(join(layout.worktree, path), `Repository skill in ${path}\n`);
    }
    const codexHome = join(layout.root, "codex-source");
    await mkdir(join(codexHome, "skills/own"), { recursive: true });
    const files = await writeScript(layout.root, {
      steps: [
        ...paths.map((path) => ({ type: "fs_read" as const, path: join(layout.worktree, path) })),
        { type: "end" },
      ],
    });
    await runAgent({
      role: "implementer",
      profile: { agent, model: null },
      itemId: "ENG-1",
      runId: `${agent}-repository-skills`,
      prompt: "implement",
      worktreePath: layout.worktree,
      pawsRoot: layout.pawsRoot,
      command: process.execPath,
      args: fakeAgentArgs(files),
      env: { ...agentEnv(), CODEX_HOME: codexHome },
      checkpoint: false,
      updatePlan: { update: async () => undefined },
    });
    const trace = await readResult(files.resultPath);
    expect(await realpath(trace.sessionCwd!)).toBe(await realpath(layout.worktree));
    expect(trace.fs).toEqual(
      paths.map((path) =>
        expect.objectContaining({ op: "read", ok: true, content: `Repository skill in ${path}\n` }),
      ),
    );
    expect(JSON.stringify(trace.prompts)).not.toContain("Paws local implementation skills");
    if (agent === "claude")
      expect(trace.sessionMeta).toHaveProperty("claudeCode.options.settingSources", [
        "user",
        "project",
      ]);
    if (agent === "codex")
      expect(await readlink(join(trace.codexHome!, "skills"))).toBe(join(codexHome, "skills"));
  });

test("a read-only session does not install a closeout stop hook", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "end" }] });
  const result = await runAgent({
    role: "reviewer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "readonly-stop",
    prompt: "review",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    readOnly: true,
    updatePlan: { update: async () => undefined },
  });
  expect(result.closeoutReport).toBeUndefined();
  const trace = await readResult(files.resultPath);
  expect(trace.sessionMeta).toEqual({
    claudeCode: {
      options: { settings: { disableAllHooks: true, attribution: { commit: "", pr: "" } } },
    },
  });
  const script = join(layout.pawsRoot, "runs", "readonly-stop", "closeout-stop.ts");
  await expect(lstat(script)).rejects.toThrow();
});

async function writeScript(
  root: string,
  script: FakeScript,
): Promise<{ scriptPath: string; resultPath: string }> {
  const scriptPath = join(root, "fake-script.json");
  const resultPath = join(root, "fake-result.json");
  await writeFile(scriptPath, JSON.stringify(script));
  return { scriptPath, resultPath };
}

function fakeAgentArgs(files: { resultPath: string; scriptPath: string }): string[] {
  return [fakeAgent, files.resultPath, files.scriptPath];
}

function agentEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GH_TOKEN: "should-not-pass",
    SSH_AUTH_SOCK: "/tmp/agent-sock",
  };
}

async function readResult(path: string): Promise<FakeResult> {
  return JSON.parse(await readFile(path, "utf8")) as FakeResult;
}

test("a killed agent reports its signal and how long the turn ran", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, {
    steps: [{ type: "spawn", command: "sh", args: ["-c", "kill -9 $PPID"] }, { type: "hang" }],
  });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-killed",
    prompt: "die",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 10_000,
    checkpoint: false,
  });
  expect(result.stopReason).toBe("error");
  expect(result.exitSignal).toBe("SIGKILL");
  expect(result.exitCode).toBeUndefined();
  expect(result.durationMs).toBeGreaterThan(0);
  expect(result.timeLimitMs).toBeUndefined();
}, 20_000);

test("an agent killed while its stdout stays open names the signal", async () => {
  const layout = await layoutRepo();
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-killed-open",
    prompt: "die",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: "sh",
    args: ["-c", "sleep 30 & kill -9 $$"],
    env: agentEnv(),
    timeoutMs: 10_000,
    cancelGraceMs: 100,
    checkpoint: false,
  });
  expect(result.exitSignal).toBe("SIGKILL");
  expect(result.errorMessage).toStartWith("Agent exited (SIGKILL) before completing the session");
}, 20_000);

test("a timeout names the step it waited for", async () => {
  await expect(withTimeout(new Promise<never>(() => undefined), 0, "session/new")).rejects.toThrow(
    "timed out waiting for session/new",
  );
});

test("a failed event delivery returns the turn's error result and delivers later events", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [] });
  const events: AcpEvent[] = [];
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-emit-failure",
    prompt: "hello",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    onEvent: (event) => {
      if (event.type === "auth_checked") throw new Error("event delivery failed");
      events.push(event);
    },
  });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("event delivery failed");
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "error",
      message: expect.stringContaining("event delivery failed"),
    }),
  );
}, 20_000);

test("a transcript that never accepts a line still returns the turn's error result", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [] });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-transcript-failure",
    prompt: "hello",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    serializeTranscript: () => {
      throw new Error("transcript write failed");
    },
    onEvent: () => undefined,
  });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("transcript write failed");
}, 20_000);

test("a timed-out turn reports the time limit it reached", async () => {
  const layout = await layoutRepo();
  const files = await writeScript(layout.root, { steps: [{ type: "hang" }] });
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-limit",
    prompt: "wait",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    timeoutMs: 300,
    cancelGraceMs: 1_000,
    checkpoint: false,
  });
  expect(result.timedOut).toBe(true);
  expect(result.timeLimitMs).toBe(300);
  expect(result.durationMs).toBeGreaterThanOrEqual(300);
}, 20_000);

test("failed work turns skip the final Closeout report", async () => {
  const layout = await layoutRepo();
  const marker = join(layout.root, "ran-on-error");
  await mkdir(join(layout.worktree, ".agents"), { recursive: true });
  await writeFile(
    join(layout.worktree, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      `  - { id: check, kind: command, gate: beforePR, exec: ["touch", "${marker}"], timeoutSeconds: 10 }`,
      "",
    ].join("\n"),
  );
  await git(["add", ".agents/closeout.yaml"], { cwd: layout.worktree });
  await git(["commit", "-m", "Add closeout policy"], { cwd: layout.worktree });
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: layout.worktree });
  const files = await writeScript(layout.root, {
    steps: [
      {
        type: "turn_error",
        message: "Internal error",
        data: {
          message: "You've hit your usage limit.",
          codexErrorInfo: "usageLimitExceeded",
        },
      },
    ],
  });
  const states: string[] = [];
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "checks-quota",
    prompt: "Run checks.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
    onAgentProcessState: (state) => states.push(state),
  });
  expect(result.stopReason).toBe("error");
  expect(result.closeoutReport).toBeUndefined();
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(states).not.toContain("closeout");
}, 20_000);

test("turn-end Closeout marks agent state as closeout and evaluates unprobed rules", async () => {
  const layout = await layoutRepo();
  await mkdir(join(layout.worktree, ".agents", "probes"), { recursive: true });
  await writeFile(join(layout.worktree, ".agents", "probes", "ok.ts"), "process.exit(0);\n");
  await writeFile(
    join(layout.worktree, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      '  - { id: check, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 10 }',
    ].join("\n"),
  );
  await writeFile(
    join(layout.worktree, ".agents", "paws.yaml"),
    [
      "version: 1",
      "probes:",
      "  - { id: ok-rule, summary: Rule passes, probe: .agents/probes/ok.ts, failOn: P1 }",
      "",
    ].join("\n"),
  );
  await git(["add", ".agents"], { cwd: layout.worktree });
  await git(["commit", "-m", "Add closeout policy and rule"], { cwd: layout.worktree });
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: layout.worktree });
  await writeFile(join(layout.worktree, "change.txt"), "hi\n");
  await git(["add", "change.txt"], { cwd: layout.worktree });
  await git(["commit", "-m", "Change"], { cwd: layout.worktree });
  const files = await writeScript(layout.root, {
    steps: [{ type: "run_check", id: "check" }, { type: "end" }],
  });
  const states: string[] = [];
  const result = await runAgent({
    profile: { agent: "claude", model: null },
    role: "implementer",
    itemId: "ENG-1",
    runId: "run-turn-end-probes",
    prompt: "Run check and finish.",
    worktreePath: layout.worktree,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    command: process.execPath,
    args: fakeAgentArgs(files),
    env: agentEnv(),
    checkpoint: false,
    updatePlan: { update: async () => undefined },
    onAgentProcessState: (state) => states.push(state),
  });
  expect(result.stopReason).toBe("end_turn");
  expect(states).toEqual(["running", "exited", "closeout", "exited"]);
  const report = JSON.parse(result.closeoutReport ?? "{}") as {
    rules?: Array<{ id: string; result?: { exitCode: number } }>;
  };
  expect(report.rules).toMatchObject([{ id: "ok-rule", result: { exitCode: 0 } }]);
}, 20_000);

test("an adapter error cannot echo a removed sign-in into the transcript or journal", async () => {
  const { home, pawsRoot, worktree } = await layoutRepo();
  const key = "synthetic-hyphenated-agent-key";
  const file = join(pawsRoot, "api-key.json");
  await writeFile(file, JSON.stringify({ kind: "api_key", agent: "claude", key }));
  const events: AcpEvent[] = [];
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "adapter-failure",
      prompt: "",
      worktreePath: worktree,
      pawsRoot,
      checkpoint: false,
      env: { HOME: home, PATH: process.env.PATH },
      command: process.execPath,
      args: [
        "-e",
        `
        require("node:fs").unlinkSync(process.env.HOME + "/.paws/api-key.json");
        console.error("provider rejected " + process.env.ANTHROPIC_API_KEY);
        process.exit(1);
      `,
      ],
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("provider rejected [redacted]");
    const transcript = await readFile(result.transcriptPath!, "utf8");
    expect(transcript).toContain("provider rejected [redacted]");
    expect(JSON.stringify({ transcript, events, lines, result })).not.toContain(key);
  } finally {
    restore();
  }
});

test("an adapter prompt error is scrubbed before the journal or error data get shortened", async () => {
  const { home, root, pawsRoot, worktree } = await layoutRepo();
  const key = "synthetic-hyphenated-agent-key";
  await writeFile(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "claude", key }),
  );
  const files = await writeScript(root, {
    steps: [
      { type: "turn_error", message: "failure " + key, data: { message: "a".repeat(1985) + key } },
    ],
  });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "prompt-failure",
      prompt: "reply",
      worktreePath: worktree,
      pawsRoot,
      checkpoint: false,
      env: { HOME: home, PATH: process.env.PATH },
      command: process.execPath,
      args: fakeAgentArgs(files),
    });
    expect(result.errorMessage).toContain("failure [redacted]");
    const transcript = await readFile(result.transcriptPath!, "utf8");
    expect(JSON.stringify({ transcript, lines, result })).not.toContain("synthetic-hyph");
  } finally {
    restore();
  }
});

test("tool property names and malformed notifications cannot repeat a launch key", async () => {
  const { home, root, pawsRoot, worktree } = await layoutRepo();
  const key = "synthetic-account-label";
  await writeFile(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "claude", key }),
  );
  const files = await writeScript(root, {
    steps: [
      { type: "unknown_response", id: { [key]: key } },
      { type: "terminal", command: "printf", args: ["safe"] },
      { type: "terminal", command: "printf", args: ["prefix-" + key] },
      { type: "fs_read", path: join(worktree, key) },
      { type: "update", update: { sessionUpdate: "malformed", detail: key } },
      {
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "read",
          title: "Inspect",
          rawOutput: { nested: [{ [key]: "value" }] },
        },
      },
      { type: "turn_error", message: "end", data: {} },
    ],
  });
  const events: AcpEvent[] = [];
  const diagnostics: string[] = [];
  const restore = setJournalSink((line) => diagnostics.push(line));
  const logger = spyOn(console, "error").mockImplementation((...args) => {
    diagnostics.push(JSON.stringify(args));
  });
  try {
    const result = await runAgent({
      role: "implementer",
      profile: { agent: "claude", model: null },
      itemId: "ENG-1",
      runId: "tool-output",
      prompt: "reply",
      worktreePath: worktree,
      pawsRoot,
      checkpoint: false,
      env: { HOME: home, PATH: process.env.PATH },
      command: process.execPath,
      args: fakeAgentArgs(files),
      onEvent: (event) => void events.push(event),
    });
    const transcript = await readFile(result.transcriptPath!, "utf8");
    expect(transcript.includes("nested")).toBe(true);
    const trace = await readResult(files.resultPath);
    expect(trace.terminals.map((entry) => entry.ok)).toEqual([true, false]);
    expect([transcript, JSON.stringify(events), ...diagnostics].some((s) => s.includes(key))).toBe(
      false,
    );
  } finally {
    restore();
    logger.mockRestore();
  }
});

test("a key matching a protocol field preserves the ACP response envelope", async () => {
  const { home, root, pawsRoot, worktree } = await layoutRepo();
  await writeFile(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "claude", key: "error" }),
  );
  const files = await writeScript(root, {
    steps: [{ type: "turn_error", message: "provider refused", data: {} }],
  });
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "field-name",
    prompt: "reply",
    worktreePath: worktree,
    pawsRoot,
    checkpoint: false,
    env: { HOME: home, PATH: process.env.PATH },
    command: process.execPath,
    args: fakeAgentArgs(files),
  });
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("provider refused");
});

const streamTool: FakeStep = {
  type: "update",
  update: { sessionUpdate: "tool_call", toolCallId: "read", title: "Inspect" },
};
async function accountStream(key: string, steps: FakeScript["steps"], resetOnTool = false) {
  const accountRedaction = new AccountRedaction();
  accountRedaction.resetOnTool = resetOnTool;
  const { home, root, pawsRoot, worktree } = await layoutRepo();
  await writeFile(
    join(pawsRoot, "api-key.json"),
    JSON.stringify({ kind: "api_key", agent: "claude", key }),
  );
  const files = await writeScript(root, { steps });
  const events: AcpEvent[] = [];
  const result = await runAgent({
    role: "implementer",
    profile: { agent: "claude", model: null },
    itemId: "ENG-1",
    runId: "chunked-account",
    accountRedaction,
    prompt: "reply",
    worktreePath: worktree,
    pawsRoot,
    checkpoint: false,
    env: { HOME: home, PATH: process.env.PATH },
    command: process.execPath,
    args: fakeAgentArgs(files),
    onEvent: (event) => void events.push(event),
  });
  const transcript = await readFile(result.transcriptPath!, "utf8");
  return { events, transcript };
}

test("account values split across ACP message and thought chunks stay out of transcripts and live output", async () => {
  const key = "synthetic-test-account-value";
  const update = (text: string, thought = false): FakeScript["steps"][number] => ({
    type: "update",
    update: {
      sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
      content: { type: "text", text },
    },
  });
  const { events, transcript } = await accountStream(key, [
    update("Answer: synthetic-"),
    update("Reason: synthe", true),
    update("test-account-"),
    update("tic-test-account-value", true),
    update("value and syn"),
    streamTool,
    update("tax matters"),
    update(key.slice(0, -1), true),
    { type: "end" },
  ]);
  const lines = transcript
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { event: AcpEvent }).event);
  for (const source of [events, lines]) {
    const text = (name: "agent_message_chunk" | "agent_thought_chunk") =>
      source
        .flatMap((event) =>
          event.type === "session_update" &&
          event.update.sessionUpdate === name &&
          event.update.content.type === "text"
            ? [event.update.content.text]
            : [],
        )
        .join("");
    expect(text("agent_message_chunk")).toBe("Answer: [redacted] and syntax matters");
    expect(text("agent_thought_chunk")).toBe("Reason: [redacted]*");
    expect(JSON.stringify(source)).not.toContain("test-account-");
  }
});

test("a tool resets the answer and an interrupted turn withholds its last account fragment", async () => {
  const key = "synthetic-account-value";
  const message = (text: string): FakeScript["steps"][number] => ({
    type: "update",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });
  const { events, transcript } = await accountStream(
    key,
    [
      message("checking files"),
      streamTool,
      message("Done "),
      message(key.slice(0, -1)),
      { type: "turn_error", message: "interrupted", data: {} },
    ],
    true,
  );
  expect(transcript).not.toContain(key.slice(0, -1));
  expect(JSON.stringify(events)).not.toContain(key.slice(0, -1));
  const boundary = events.findIndex(
    (event) => event.type === "session_update" && event.update.sessionUpdate === "tool_call",
  );
  expect(boundary).toBeGreaterThan(0);
  expect(
    events
      .slice(boundary + 1)
      .flatMap((event) =>
        event.type === "session_update" &&
        event.update.sessionUpdate === "agent_message_chunk" &&
        event.update.content.type === "text"
          ? [event.update.content.text]
          : [],
      )
      .join(""),
  ).toBe("Done ");
});
