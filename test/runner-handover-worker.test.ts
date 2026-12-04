import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { git } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import type { RunnerJob } from "../src/runner-execution";
import {
  executeRunnerCommand,
  HANDOVER_COMMIT_MESSAGE,
  QUESTION_COMMIT_MESSAGE,
} from "../src/runner-worker";
import { withoutJournalTime } from "../src/runner-protocol";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const linux = process.platform === "linux" && process.getuid!() !== 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const EXECUTION = "01J00000000000000000000001";
const SESSION = "4f1c2a3b-claude-session";

async function fixture(agent: "claude" | "codex" | "grok" = "claude") {
  const root = mkdtempSync(join(tmpdir(), "paws-handover-worker-"));
  roots.push(root);
  const source = join(root, "source");
  const agentHome = join(root, "home");
  const workRoot = join(root, "work");
  const output = join(root, "output", EXECUTION);
  for (const path of [source, agentHome, output]) mkdirSync(path, { recursive: true });
  const home = signInRunnerAccount(agentHome, agent);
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
  const runId = "01J0000000000000000000RUN1";
  const command: RunnerJob["command"] = {
    id: "cmd",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId,
    itemId: "item",
    generation: 4,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent, model: "fixture-model" },
    account: RUNNER_ACCOUNT,
    repository: {
      owner: "acme",
      repo: "repo",
      remoteUrl: "https://github.com/acme/repo.git",
      baseSha,
    },
    prompt: "Implement the request",
  };
  const checkout = join(workRoot, runId);
  const project = join(home, ".claude", "projects", checkout.replace(/[^a-zA-Z0-9]/g, "-"));
  const events = () =>
    existsSync(join(output, "events.jsonl"))
      ? readFileSync(join(output, "events.jsonl"), "utf8").replace(/^.+$/gm, (line) => {
          try {
            return JSON.stringify(withoutJournalTime(JSON.parse(line)));
          } catch {
            return line;
          }
        })
      : "";
  const until = async (marker: string, signal: AbortSignal) => {
    while (!events().includes(marker)) await delay(10, undefined, { signal });
  };
  /**
   * Paws asks for one handover once the worker's journal holds `marker`, with `limitMs` to
   * finish it; it never asks again.
   */
  const requestWhen =
    (marker: string, limitMs = 120_000) =>
    async (sequence: number, signal: AbortSignal) => {
      if (sequence > 1) await new Promise((_, reject) => signal.addEventListener("abort", reject));
      await until(marker, signal);
      return { deadline: Date.now() + limitMs };
    };
  async function execute(
    steps: FakeScript["steps"],
    extra: Partial<Parameters<typeof executeRunnerCommand>[0]> = {},
    /** Steps for the agent's next spawns, after `steps`. */
    later: FakeScript["steps"][] = [],
  ) {
    writeFileSync(
      join(root, "script.json"),
      JSON.stringify({
        model: "fixture-model",
        sessionId: SESSION,
        // A runner's Grok signs in with its cached `grok login` token.
        ...(agent === "grok" ? { authMethods: [{ id: "cached_token", name: "Grok login" }] } : {}),
        steps,
        ...(later.length ? { sessions: [steps, ...later] } : {}),
      }),
    );
    return executeRunnerCommand({
      job: { executionId: EXECUTION, command },
      repositoryBundle,
      outputDirectory: output,
      workRoot,
      home: agentHome,
      resultsGid: process.getgid!(),
      launch: {
        command: process.execPath,
        args: [fakeAgent, join(root, "trace.json"), join(root, "script.json")],
      },
      ...extra,
    });
  }
  const sessionFile = {
    type: "write_file",
    path: join(project, `${SESSION}.jsonl`),
    content: '{"type":"user"}\n',
  } as const;
  const toolCall = (status: "in_progress" | "completed", delayMs?: number) => ({
    type: "update" as const,
    update:
      status === "in_progress"
        ? {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Run the tests",
            kind: "execute",
            status,
          }
        : { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status },
    ...(delayMs ? { delayMs } : {}),
  });
  /** What the clone of the WIP commit holds, read from the published candidate bundle. */
  async function published(sha: string) {
    const clone = join(root, "published");
    // The bundle leaves out the base, which Paws already holds.
    await git(["clone", "-q", source, clone]);
    await git(["-C", clone, "fetch", "-q", join(output, "candidate.bundle"), "HEAD"]);
    await git(["-C", clone, "checkout", "-q", "FETCH_HEAD"]);
    expect((await git(["-C", clone, "rev-parse", "HEAD"])).trim()).toBe(sha);
    return clone;
  }
  return {
    root,
    home,
    output,
    command,
    checkout,
    baseSha,
    execute,
    events,
    requestWhen,
    until,
    sessionFile,
    toolCall,
    published,
  };
}

test.skipIf(!linux)(
  "a preservation worker checkpoints edits and snapshots the previous session without launching an agent",
  async () => {
    const f = await fixture();
    await f.execute([], {
      async runAgent({ onEvent, role, worktreePath }) {
        mkdirSync(join(f.sessionFile.path, ".."), { recursive: true });
        writeFileSync(f.sessionFile.path, f.sessionFile.content);
        await onEvent?.({ type: "session_started", role, sessionId: SESSION, cwd: worktreePath });
        return {
          role,
          stopReason: "end_turn",
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
        };
      },
    });
    for (const name of ["result.json", "session.json", "session.ndjson.gz"])
      rmSync(join(f.output, name), { force: true });
    writeFileSync(join(f.checkout, "latest.txt"), "unsaved work");
    const result = await f.execute([], {
      resume: true,
      preserveStalled: true,
      runAgent: () => {
        throw new Error("Preservation must not launch an agent");
      },
    });
    expect(result.run.failureReason).toBe("worker_stalled");
    const clone = await f.published(result.candidateSha!);
    expect(readFileSync(join(clone, "latest.txt"), "utf8")).toBe("unsaved work");
    expect(JSON.parse(readFileSync(join(f.output, "session.json"), "utf8"))).toMatchObject({
      sessionId: SESSION,
      commitSha: result.candidateSha,
    });
  },
);

test.skipIf(!linux)("an exited error result keeps its prepared handover snapshot", async () => {
  const f = await fixture();
  const result = await f.execute([], {
    handover: f.requestWhen('"type":"session_started"'),
    async runAgent({ onEvent, role, worktreePath, signal }) {
      mkdirSync(join(f.sessionFile.path, ".."), { recursive: true });
      writeFileSync(f.sessionFile.path, f.sessionFile.content);
      writeFileSync(join(worktreePath, "latest.txt"), "unsaved work");
      await onEvent?.({ type: "session_started", role, sessionId: SESSION, cwd: worktreePath });
      if (!signal?.aborted)
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
      return {
        role,
        sessionId: SESSION,
        stopReason: "error",
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
      };
    },
  });
  expect(result.run.handedOver).toBe(true);
  expect(JSON.parse(readFileSync(join(f.output, "session.json"), "utf8"))).toMatchObject({
    sessionId: SESSION,
    commitSha: result.candidateSha,
  });
});

test.skipIf(!linux)(
  "a handover waits for the running tool call, then publishes a WIP commit of the worktree and the Claude session",
  async () => {
    const context = await fixture();
    const result = await context.execute(
      [
        context.sessionFile,
        { type: "write_file", path: join(context.checkout, "started.txt"), content: "started\n" },
        context.toolCall("in_progress", 400),
        // Written while the tool call runs, after Paws asked for the handover.
        { type: "write_file", path: join(context.checkout, "tool.txt"), content: "tool output\n" },
        context.toolCall("completed"),
        { type: "hang" },
      ],
      { handover: context.requestWhen('"toolCallId":"tool-1"') },
    );
    expect(result.run).toMatchObject({
      handedOver: true,
      cancelled: false,
      agentExited: true,
      stopReason: "cancelled",
    });
    const sha = result.candidateSha!;
    expect(sha).toMatch(/^[a-f0-9]{40}$/);
    expect(sha).not.toBe(context.baseSha);
    // The WIP commit is exactly the runner's worktree: nothing is left uncommitted.
    expect((await git(["-C", context.checkout, "rev-parse", "HEAD"])).trim()).toBe(sha);
    expect((await git(["-C", context.checkout, "status", "--porcelain"])).trim()).toBe("");
    expect((await git(["-C", context.checkout, "log", "-1", "--format=%s"])).trim()).toBe(
      HANDOVER_COMMIT_MESSAGE,
    );
    const clone = await context.published(sha);
    expect(readFileSync(join(clone, "started.txt"), "utf8")).toBe("started\n");
    expect(readFileSync(join(clone, "tool.txt"), "utf8")).toBe("tool output\n");
    expect((await git(["-C", clone, "diff", "--stat", sha])).trim()).toBe("");
    // The same snapshot a turn end takes, with the WIP commit and the turn.
    const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
    expect(metadata).toMatchObject({
      agent: "claude",
      sessionId: SESSION,
      workspacePath: context.checkout,
      commitSha: sha,
      turn: 4,
    });
    const bundle = gunzipSync(readFileSync(join(context.output, "session.ndjson.gz")))
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { path: string });
    expect(bundle.map((entry) => entry.path)).toEqual([
      expect.stringMatching(new RegExp(`/${SESSION}\\.jsonl$`)),
    ]);
    expect(context.events()).toContain('{"type":"handover","handedOver":true}');
    expect(context.events()).not.toContain('"handedOver":false');
  },
);

test.skipIf(!linux)(
  "a Codex handover publishes the WIP commit and the session's rollout",
  async () => {
    const context = await fixture("codex");
    const rollout = `.codex/sessions/2026/10/27/rollout-2026-10-27T00-38-23-${SESSION}.jsonl`;
    const result = await context.execute(
      [
        {
          type: "write_file",
          path: join(context.home, rollout),
          content: '{"type":"session_meta"}\n',
        },
        { type: "write_file", path: join(context.checkout, "work.txt"), content: "work\n" },
        context.toolCall("in_progress", 100),
        context.toolCall("completed"),
        { type: "hang" },
      ],
      { handover: context.requestWhen('"toolCallId":"tool-1"') },
    );
    expect(result.run.handedOver).toBe(true);
    const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
    expect(metadata).toMatchObject({
      agent: "codex",
      sessionId: SESSION,
      commitSha: result.candidateSha,
      turn: 4,
    });
    const bundle = gunzipSync(readFileSync(join(context.output, "session.ndjson.gz")))
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { path: string });
    expect(bundle.map((entry) => entry.path)).toEqual([rollout]);
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("work\n");
    expect(context.events()).toContain('{"type":"handover","handedOver":true}');
  },
);

test.skipIf(!linux)("a Grok handover publishes the WIP commit and the session folder", async () => {
  const context = await fixture("grok");
  const folder = `.grok/sessions/${context.checkout.replaceAll("/", "%2F")}/${SESSION}`;
  const result = await context.execute(
    [
      {
        type: "write_file",
        path: join(context.home, folder, "updates.jsonl"),
        content: '{"update":"user_message"}\n',
      },
      { type: "write_file", path: join(context.home, folder, "summary.json"), content: "{}" },
      { type: "write_file", path: join(context.checkout, "work.txt"), content: "work\n" },
      context.toolCall("in_progress", 100),
      context.toolCall("completed"),
      { type: "hang" },
    ],
    { handover: context.requestWhen('"toolCallId":"tool-1"') },
  );
  expect(result.run.handedOver).toBe(true);
  const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
  expect(metadata).toMatchObject({
    agent: "grok",
    sessionId: SESSION,
    workspacePath: context.checkout,
    commitSha: result.candidateSha,
    turn: 4,
  });
  const bundle = gunzipSync(readFileSync(join(context.output, "session.ndjson.gz")))
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { path: string });
  expect(bundle.map((entry) => entry.path)).toEqual([
    `${folder}/summary.json`,
    `${folder}/updates.jsonl`,
  ]);
  const clone = await context.published(result.candidateSha!);
  expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("work\n");
});

test.skipIf(!linux)(
  "a handover with no safe point in time is reported and the session keeps running",
  async () => {
    const context = await fixture();
    const result = await context.execute(
      [
        context.sessionFile,
        context.toolCall("in_progress", 800),
        context.toolCall("completed"),
        { type: "write_file", path: join(context.checkout, "done.txt"), content: "done\n" },
        { type: "end" },
      ],
      { handover: context.requestWhen('"toolCallId":"tool-1"', 150) },
    );
    expect(context.events()).toContain('{"type":"handover","handedOver":false,"reason":"timeout"}');
    // The agent finished its turn on this runner, as if no handover had been asked for.
    expect(result.run.handedOver).toBeUndefined();
    expect(result.run.stopReason).toBe("end_turn");
    expect(result.run.cancelled).toBe(false);
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "done.txt"), "utf8")).toBe("done\n");
  },
);

test.skipIf(!linux)(
  "a session waiting on ask_team hands over without waiting for the answer, and its question is published",
  async () => {
    const context = await fixture();
    const result = await context.execute(
      [
        context.sessionFile,
        { type: "write_file", path: join(context.checkout, "draft.txt"), content: "draft\n" },
        {
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "ask-1",
            title: "ask_team",
            kind: "other",
            status: "in_progress",
          },
        },
        { type: "ask_team", question: "Which color should the button be?" },
        { type: "hang" },
      ],
      {
        handover: context.requestWhen('"type":"question"'),
        // Paws answers the Closeout policy request; nobody answers the question.
        answer: (requestId, signal) =>
          context
            .events()
            .includes(`{"type":"closeout_policy","requestId":"${requestId}","offset":0}`)
            ? Promise.resolve({ answer: "{}" })
            : new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
              ),
      },
    );
    expect(result.run.handedOver).toBe(true);
    const questions = context
      .events()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; question?: string })
      .filter((event) => event.type === "question");
    expect(questions.map((event) => event.question)).toEqual(["Which color should the button be?"]);
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "draft.txt"), "utf8")).toBe("draft\n");
    const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
    expect(metadata.commitSha).toBe(result.candidateSha);
  },
);

/** Paws posts the question and acknowledges it at once; the Closeout policy request gets none. */
const POSTED = "Question posted to the team. End your turn now.";
const postQuestion = (events: () => string) => async (requestId: string, signal: AbortSignal) =>
  events().includes(`{"type":"closeout_policy","requestId":"${requestId}","offset":0}`)
    ? { answer: "{}" }
    : events().includes(`"requestId":"${requestId}"`)
      ? { answer: POSTED }
      : await new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );

test.skipIf(!linux)(
  "a posted question ends the turn: the worktree is committed, the session saved, and nothing after it runs",
  async () => {
    const context = await fixture();
    Object.assign(context.command, { questionEndsTurn: true });
    const result = await context.execute(
      [
        context.sessionFile,
        { type: "write_file", path: join(context.checkout, "draft.txt"), content: "draft\n" },
        {
          type: "ask_team",
          question: "Which color should the button be?",
          options: ["Red", "Blue"],
        },
        { type: "hang" },
      ],
      { answer: postQuestion(context.events) },
    );
    expect(result.run).toMatchObject({
      stopReason: "end_turn",
      cancelled: false,
      interrupted: false,
      agentExited: true,
    });
    const questions = context
      .events()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; options?: unknown })
      .filter((event) => event.type === "question");
    expect(questions.map((event) => event.options)).toEqual([["Red", "Blue"]]);
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "draft.txt"), "utf8")).toBe("draft\n");
    expect(await git(["-C", clone, "log", "-1", "--format=%s"])).toContain(QUESTION_COMMIT_MESSAGE);
    const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
    expect(metadata).toMatchObject({ sessionId: SESSION, commitSha: result.candidateSha });
  },
);

test.skipIf(!linux)(
  "without questionEndsTurn, as on an older control plane, the agent goes on after its question",
  async () => {
    const context = await fixture();
    const result = await context.execute(
      [
        context.sessionFile,
        { type: "ask_team", question: "Which color should the button be?" },
        { type: "write_file", path: join(context.checkout, "after.txt"), content: "after\n" },
        { type: "end" },
      ],
      { answer: postQuestion(context.events) },
    );
    expect(result.run).toMatchObject({ stopReason: "end_turn", cancelled: false });
    expect(existsSync(join(context.checkout, "after.txt"))).toBe(true);
  },
);

const TIMED_OUT = '{"type":"handover","handedOver":false,"reason":"timeout"}';

test.skipIf(!linux)(
  "a tool call running beside a waiting ask_team question holds the handover until it finishes",
  async () => {
    const context = await fixture();
    const result = await context.execute(
      [
        context.sessionFile,
        context.toolCall("in_progress"),
        { type: "ask_team", question: "Which color should the button be?" },
        context.toolCall("completed"),
        { type: "end" },
      ],
      {
        handover: context.requestWhen('"type":"question"', 300),
        // The question is answered once the handover gave up, so the turn can end.
        answer: async (requestId, signal) => {
          if (
            context
              .events()
              .includes(`{"type":"closeout_policy","requestId":"${requestId}","offset":0}`)
          )
            return { answer: "{}" };
          await context.until(TIMED_OUT, signal);
          return { answer: "Blue" };
        },
      },
    );
    expect(context.events()).toContain(TIMED_OUT);
    expect(result.run.handedOver).toBeUndefined();
    expect(result.run.stopReason).toBe("end_turn");
  },
);

test.skipIf(!linux)("Paws can ask again after a handover timed out", async () => {
  const context = await fixture();
  const result = await context.execute(
    [
      context.sessionFile,
      { type: "write_file", path: join(context.checkout, "work.txt"), content: "work\n" },
      context.toolCall("in_progress", 800),
      context.toolCall("completed"),
      { type: "hang" },
    ],
    {
      async handover(sequence, signal) {
        if (sequence === 1) {
          await context.until('"toolCallId":"tool-1"', signal);
          return { deadline: Date.now() + 150 };
        }
        await context.until(TIMED_OUT, signal);
        return { deadline: Date.now() + 120_000 };
      },
    },
  );
  expect(context.events()).toContain(TIMED_OUT);
  expect(result.run.handedOver).toBe(true);
  const clone = await context.published(result.candidateSha!);
  expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("work\n");
  expect(existsSync(join(context.output, "session.json"))).toBe(true);
});

const thinking = (context: Awaited<ReturnType<typeof fixture>>, withSession: boolean) => [
  ...(withSession ? [context.sessionFile] : []),
  { type: "write_file" as const, path: join(context.checkout, "work.txt"), content: "work\n" },
  {
    type: "update" as const,
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    },
  },
  { type: "hang" as const },
];

test.skipIf(!linux)(
  "once the agent stopped, the WIP commit and the session snapshot are made even past the deadline",
  async () => {
    const context = await fixture();
    let deadline = 0;
    const result = await context.execute(thinking(context, true), {
      async handover(sequence, signal) {
        if (sequence > 1)
          await new Promise((_, reject) => signal.addEventListener("abort", reject));
        await context.until('"thinking"', signal);
        // The safe point is there at once; the commit and snapshot outlast this deadline.
        deadline = Date.now() + 20;
        return { deadline };
      },
    });
    expect(Date.now()).toBeGreaterThan(deadline);
    expect(context.events()).toContain('{"type":"handover_interrupted"}');
    expect(context.events()).toContain('{"type":"handover","handedOver":true}');
    expect(result.run.handedOver).toBe(true);
    expect(result.run.handoverFailure).toBeUndefined();
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("work\n");
    const metadata = JSON.parse(readFileSync(join(context.output, "session.json"), "utf8"));
    expect(metadata.commitSha).toBe(result.candidateSha);
  },
);

test.skipIf(!linux)(
  "a snapshot that fails after the interrupt ends the run with its reason, and the run stays on this runner",
  async () => {
    const context = await fixture();
    // Claude left no session file to save.
    const result = await context.execute(thinking(context, false), {
      handover: context.requestWhen('"thinking"'),
    });
    expect(context.events()).toContain('{"type":"handover_interrupted"}');
    expect(context.events()).toContain(
      '{"type":"handover","handedOver":false,"reason":"snapshot"}',
    );
    expect(context.events()).not.toContain('"handedOver":true');
    expect(result.run.handedOver).toBeUndefined();
    expect(result.run.handoverFailure).toBe("snapshot");
    // An interrupted turn, not a cancel: Paws keeps its session holder on this runner.
    expect(result.run.cancelled).toBe(false);
    expect(result.run.interrupted).toBe(true);
    expect(result.run.sessionId).toBe(SESSION);
    expect(existsSync(join(context.output, "session.json"))).toBe(false);
    // The WIP commit is still published, so the next turn here starts from it.
    const clone = await context.published(result.candidateSha!);
    expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("work\n");
    expect(await git(["-C", clone, "log", "--format=%s"])).toContain(HANDOVER_COMMIT_MESSAGE);
  },
);

test.skipIf(!linux)(
  "a WIP commit that outlasts its own timeout fails the handover with that reason",
  async () => {
    const context = await fixture();
    const result = await context.execute(thinking(context, true), {
      handover: context.requestWhen('"thinking"'),
      handoverStepTimeoutMs: 1,
    });
    expect(context.events()).toContain('{"type":"handover","handedOver":false,"reason":"commit"}');
    expect(result.run.handedOver).toBeUndefined();
    expect(result.run.handoverFailure).toBe("commit");
    expect(result.run.cancelled).toBe(false);
    expect(existsSync(join(context.output, "session.json"))).toBe(false);
  },
);

test.skipIf(!linux)("an implement turn is not offered start_work and goes on", async () => {
  const context = await fixture();
  const result = await context.execute([
    context.sessionFile,
    { type: "start_work", plan: "Change the acme checkout button." },
    { type: "host_tool", name: "list_transcripts", arguments: {} },
    { type: "write_file", path: join(context.checkout, "after.txt"), content: "after\n" },
    { type: "end" },
  ]);
  const trace = JSON.parse(readFileSync(join(context.root, "trace.json"), "utf8"));
  const tools = trace.mcpServers[0].env
    .find((entry: { name: string }) => entry.name === "PAWS_HOST_TOOLS")
    .value.split(",");
  expect(tools).toContain("reply");
  expect(tools).not.toContain("start_work");
  expect(tools).not.toContain("list_transcripts");
  expect(tools).not.toContain("read_transcript");
  expect(trace.hostTools).toMatchObject([{ name: "list_transcripts", ok: false }]);
  expect(trace.updates[0]).toMatchObject({ ok: false });
  expect(result.run).toMatchObject({ stopReason: "end_turn", cancelled: false });
  expect(existsSync(join(context.checkout, "after.txt"))).toBe(true);
});
