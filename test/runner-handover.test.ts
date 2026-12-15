import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, like, sql } from "drizzle-orm";
import { candidateRef, mirrorPath, type AskTeamContext } from "../src/acp";
import { createAgentSessions, createFakeAgentSessionObjects } from "../src/agent-sessions";
import {
  accrueAwake,
  applyWorkItemEvent,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  getWorkItem,
  insertQueuedItem,
  loseRunnerWork,
  saveCheckpoint,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../src/db";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { verifyRunnerCommand, type RunnerCommand, type RunnerEvent } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRemoteAgentRunner, createRemoteHandover } from "../src/runner-backend";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { CURRENT_RUNNER_RELEASE, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

type RunCommand = Extract<RunnerCommand, { type: "run" }>;
type Setup = Awaited<ReturnType<typeof setup>>;

const gitEnv = (home: string) => ({
  PATH: "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "paws-handover-"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const now = () => Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-work", now());
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-work",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now: now(),
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values({
      workspaceId: workspace.id,
      repository: "fixture/repository",
      teamId: "fixture-team",
    }),
  );
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
    now,
  });
  const key = await createRunnerKey(join(root, "client"));
  const pending = { name: "A", csr: key.csr };
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now(),
    teamIds: [],
  };
  const runnerId = (
    await control.enroll({
      ...pending,
      token: (await control.createEnrollment(principal, pending)).token,
    })
  ).runnerId;
  await seed(db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ status: "active", ownerUserId: userId })
      .where(eq(q.t.runner.id, runnerId)),
  );
  const release = (version: string) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId, runnerVersion: version, reportedAt: now() })
        .onConflictDoUpdate({
          target: q.t.runnerHostStatus.runnerId,
          set: { runnerVersion: version },
        }),
    );
  const commands = (runId: string, kind: string) =>
    db.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.runnerCommand.id })
          .from(q.t.runnerCommand)
          .where(and(eq(q.t.runnerCommand.runId, runId), eq(q.t.runnerCommand.kind, kind))),
      ),
    );
  const runnerWork = async (runId: string) =>
    (await db.run((q) =>
      q.one(
        q.orm
          .select({
            generation: q.t.runnerWork.generation,
            lastSequence: q.t.runnerWork.lastSequence,
          })
          .from(q.t.runnerWork)
          .where(eq(q.t.runnerWork.runId, runId)),
      ),
    ))!;
  await release(CURRENT_RUNNER_RELEASE);
  const signing = generateKeyPairSync("ed25519");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: signing.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now,
  });
  const results = createRunnerResults({ store: db, work, now });
  const health = createRunnerHealth({ store: db, work, now });
  const sessions = createAgentSessions({
    db,
    work,
    objects: createFakeAgentSessionObjects(),
    key: randomBytes(32),
    now,
  });
  const git = (args: string[]) => {
    const child = Bun.spawnSync(["/usr/bin/git", ...args], { env: gitEnv(root) });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  // Paws' bare mirror of the repository, and the runner's checkout of the same repository.
  const source = join(root, "source");
  git(["init", "-q", "-b", "main", source]);
  writeFileSync(join(source, "result.txt"), "base");
  git(["-C", source, "add", "."]);
  git(["-C", source, "commit", "-q", "-m", "Base"]);
  const base = git(["-C", source, "rev-parse", "HEAD"]);
  const paws = mirrorPath(root, "fixture", "repository");
  git(["clone", "-q", "--bare", source, paws]);
  const runner = join(root, "runner-worktree");
  git(["clone", "-q", source, runner]);
  /** The item's head on the Paws side: its candidate ref in the mirror. */
  const head = (id: string) => `${candidateRef(`display-${id}`)}`;
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db),
    work,
    results,
    health,
    now,
    pollIntervalMs: 1,
    // Through networkGit in production; here Paws fetches the WIP commit from the runner's checkout.
    async fetchCandidate(candidate) {
      git(["-C", candidate.mirror, "fetch", "-q", runner, candidate.candidateSha]);
      git(["-C", candidate.mirror, "update-ref", candidate.ref, candidate.candidateSha]);
    },
  });
  const seen = new Set<string>();
  async function next() {
    for (let index = 0; index < 5000; index++) {
      for (const envelope of await work.commands(runnerId)) {
        const verified = verifyRunnerCommand(envelope, {
          trustedKeys: new Map([["fixture", signing.publicKey]]),
          runnerId,
          workspaceId: workspace.id,
          now: now(),
          allowedRepositories: ["fixture/repository"],
          claimCommand: (id) => !seen.has(id) && Boolean(seen.add(id)),
        });
        if (verified.ok) {
          await work.acknowledge(runnerId, verified.command.id);
          const command = verified.command;
          if (command.type === "cancel")
            await work.heartbeat(
              runnerId,
              1,
              {},
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              [{ runId: command.runId, generation: command.generation, commandId: command.id }],
            );
          return command;
        }
      }
      await delay(1);
    }
    throw new Error("No dispatched runner command");
  }
  let sequence = 0;
  async function item() {
    git(["-C", runner, "reset", "-q", "--hard", base]);
    git(["-C", runner, "clean", "-qfd"]);
    await seed(db, (q) =>
      q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.status, "active")),
    );
    await work.heartbeat(runnerId);
    const id = `item-${++sequence}`;
    git(["--git-dir", paws, "update-ref", head(id), base]);
    const sessionKey = `session-${sequence}`;
    const record = await insertQueuedItem(db, { id, now: now(), sessionKey });
    const { run } = await beginImplementRun(db, id, now());
    await recordLinearInstallation(db, {
      organizationId: "fixture-work",
      oauthClientId: "fixture-app",
      appUserId: "app-user",
      sessionId: sessionKey,
      teamId: "fixture-team",
      observedAtMs: now(),
    });
    await bindLinearSessionTask(db, sessionKey, record.delegationId, {
      actorId: "owner",
    });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, id)),
    );
    await bindWorkItemRepository(db, id, {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
    });
    return { id, runId: run.id };
  }
  /** One turn of `item` on the fake runner; `runner` drives the runner's side. */
  async function turn(
    record: { id: string; runId: string },
    drive: (command: RunCommand) => Promise<void>,
    askTeam?: (question: string, context: AskTeamContext) => Promise<{ answer: string }>,
    signal?: AbortSignal,
    /** A turn Paws stops ends as cancelled or with the abort, like the orchestrator sees it. */
    stopped = false,
  ) {
    const notices: string[] = [];
    const running = backend.forItem(record.id)({
      profile: { agent: "claude", model: "model" },
      role: "implementer",
      itemId: `display-${record.id}`,
      runId: record.runId,
      prompt: "Implement fixture",
      worktreePath: join(root, "workspace"),
      pawsRoot: root,
      networkGit: async () => "",
      ...(signal ? { signal } : {}),
      ...(askTeam
        ? { askTeam: { ask: (request, context) => askTeam(request.question, context) } }
        : {}),
      onEvent(event) {
        if (event.type === "progress") notices.push(event.text);
      },
    });
    const settled =
      signal && stopped
        ? running.catch((error: unknown) => {
            if (!signal.aborted) throw error;
            return null;
          })
        : running;
    const command = (await next()) as RunCommand;
    await drive(command);
    return { result: (await settled)!, notices, command };
  }
  async function grant(command: RunCommand) {
    return (
      await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      })
    ).token;
  }
  async function events(command: RunCommand, list: RunnerEvent[]) {
    const token = await grant(command);
    const after = (await runnerWork(command.runId)).lastSequence;
    for (const [index, event] of list.entries())
      await work.event({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        sequence: after + index + 1,
        token,
        event,
      });
  }
  async function submit(
    command: RunCommand,
    extra: {
      handedOver?: true;
      candidateSha?: string;
      handoverFailure?: "commit" | "snapshot" | "publication";
      stopReason?: "end_turn" | "cancelled";
      errorMessage?: string;
    },
  ) {
    await results.submit({
      runnerId,
      runId: command.runId,
      generation: command.generation,
      token: await grant(command),
      result: {
        executionId: workspaceId(),
        commandId: command.id,
        role: "implementer",
        stopReason: extra.handedOver || extra.handoverFailure ? "cancelled" : "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        sessionId: "claude-session",
        identity: { session: "claude-session", model: "model", provider: "anthropic" },
        ...extra,
      },
    });
  }
  /** What the runner does on a handover: commit the worktree, seal the session, end handedOver. */
  async function handOver(command: RunCommand) {
    const handover = await next();
    expect(handover).toMatchObject({
      type: "handover",
      runId: command.runId,
      generation: command.generation,
    });
    writeFileSync(join(runner, "result.txt"), "half done");
    writeFileSync(join(runner, "notes.txt"), "next: finish the parser");
    git(["-C", runner, "add", "-A"]);
    git(["-C", runner, "commit", "-q", "-m", "Save work in progress"]);
    const wip = git(["-C", runner, "rev-parse", "HEAD"]);
    const access = { runnerId, runId: command.runId, token: await grant(command) };
    const bundle = randomBytes(10_000);
    await sessions.upload(access, {
      generation: command.generation,
      offset: 0,
      sha256: createHash("sha256").update(bundle).digest("hex"),
      data: bundle.toString("base64"),
    });
    await sessions.finish(access, {
      generation: command.generation,
      sizeBytes: bundle.length,
      sha256: createHash("sha256").update(bundle).digest("hex"),
      agent: "claude",
      agentVersion: "2.1.7",
      sessionId: "claude-session",
      workspacePath: `/var/lib/paws-agent/work/${command.runId}`,
      commitSha: wip,
      turn: command.generation,
    });
    // The runner commits to the handover before it publishes the result.
    await events(command, [{ type: "handover", handedOver: true }]);
    await submit(command, { handedOver: true, candidateSha: wip });
    return wip;
  }
  return {
    root,
    db,
    git,
    paws,
    head,
    runner,
    base,
    sessions,
    backend,
    item,
    turn,
    events,
    submit,
    handOver,
    next,
    commands,
    runnerWork,
    work,
    runnerId,
    async cleanup() {
      await close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let context: Setup;
beforeAll(async () => {
  context = await setup();
});
afterAll(async () => await context.cleanup());

test("a fake runner handover leaves its WIP commit on the Paws side as the checkpoint, with its session", async () => {
  const { git, paws, runner } = context;
  const record = await context.item();
  let wip = "";
  let outcome: unknown;
  const stop = new AbortController();
  const turn = context.turn(
    record,
    async (command) => {
      try {
        const handing = context.backend.handOverItem(record.id);
        wip = await context.handOver(command);
        outcome = await handing;
      } finally {
        // A is the only runner, so the session waits for another one until the run stops.
        stop.abort();
      }
    },
    undefined,
    stop.signal,
  );
  await expect(turn).rejects.toThrow();
  expect(outcome).toEqual({ status: "handed_over", wipCommit: wip });
  // Paws' candidate ref holds the runner's worktree exactly.
  const ref = context.head(record.id);
  expect(git(["--git-dir", paws, "rev-parse", ref])).toBe(wip);
  expect(git(["--git-dir", paws, "rev-parse", `${ref}^{tree}`])).toBe(
    git(["-C", runner, "rev-parse", "HEAD^{tree}"]),
  );
  expect((await getWorkItem(context.db, record.id))?.checkpoint).toMatchObject({
    phase: "running",
    baseSha: context.base,
    wipCommit: wip,
  });
  // The session another runner restores is the one sealed with the WIP commit and the turn.
  const { generation } = await context.runnerWork(record.runId);
  expect(await context.sessions.snapshot(record.runId, generation)).toMatchObject({
    status: "sealed",
    sessionId: "claude-session",
    commitSha: wip,
    turn: generation,
  });
});

test("a runner that can't read its own skills folder is excluded instead of failing the start", async () => {
  const record = await context.item();
  const stop = new AbortController();
  const message =
    "Run failed during agent: Error: EACCES: permission denied, scandir '/var/lib/paws-agent/.paws-accounts/binding/.paws-skills/versions/e70479e6/.codex/skills'";
  const attempts = () =>
    context.db.run((q) =>
      q.all(
        q.orm
          .select({
            runnerId: q.t.runFallbackAttempt.runnerId,
            key: q.t.runFallbackAttempt.excludedKey,
          })
          .from(q.t.runFallbackAttempt)
          .where(eq(q.t.runFallbackAttempt.runId, record.runId)),
      ),
    );
  const turn = context.turn(
    record,
    async (command) => {
      try {
        await context.submit(command, { stopReason: "cancelled", errorMessage: message });
        await waitFor(async () => (await attempts()).length > 0);
      } finally {
        stop.abort();
      }
    },
    undefined,
    stop.signal,
  );
  await expect(turn).rejects.toThrow();
  expect(await attempts()).toEqual([{ runnerId: context.runnerId, key: context.runnerId }]);
});

test("a session waiting on ask_team hands over without losing its question", async () => {
  const record = await context.item();
  const asked: { question: string; abortedWhilePosting?: boolean }[] = [];
  let posted!: () => void;
  const posting = new Promise<void>((resolve) => (posted = resolve));
  const { result } = await context.turn(
    record,
    async (command) => {
      await context.events(command, [
        { type: "question", text: "Which color should the button be?", options: ["Red", "Blue"] },
      ]);
      while (!asked.length) await delay(1);
      const handing = context.backend.handOverItem(record.id);
      // The runner hands over while Paws is still posting the question.
      await context.handOver(command);
      await delay(20);
      posted();
      expect(await handing).toMatchObject({ status: "handed_over" });
    },
    async (question, ask) => {
      const entry: (typeof asked)[number] = { question };
      asked.push(entry);
      await posting;
      entry.abortedWhilePosting = ask.signal.aborted;
      return { answer: "Question posted to the team." };
    },
  );
  expect(result.handedOver).toBe(true);
  // Paws finished posting the question; the handover never cancelled it.
  expect(asked).toEqual([
    { question: "Which color should the button be?", abortedWhilePosting: false },
  ]);
});

test("a handover that fails after the interrupt while Paws posts a question keeps the question", async () => {
  const record = await context.item();
  const asked: { question: string; abortedWhilePosting?: boolean }[] = [];
  let posted!: () => void;
  const posting = new Promise<void>((resolve) => (posted = resolve));
  const { result } = await context.turn(
    record,
    async (command) => {
      await context.events(command, [
        { type: "question", text: "Which color should the button be?", options: ["Red", "Blue"] },
      ]);
      while (!asked.length) await delay(1);
      const handing = context.backend.handOverItem(record.id);
      await context.next();
      // The snapshot fails after the interrupt while Paws is still posting the question.
      await context.events(command, [
        { type: "handover_interrupted" },
        { type: "handover", handedOver: false, reason: "snapshot" },
      ]);
      await context.submit(command, { handoverFailure: "snapshot" });
      await delay(20);
      posted();
      expect(await handing).toEqual({ status: "failed", reason: "snapshot" });
    },
    async (question, ask) => {
      const entry: (typeof asked)[number] = { question };
      asked.push(entry);
      await posting;
      entry.abortedWhilePosting = ask.signal.aborted;
      return { answer: "Question posted to the team." };
    },
  );
  // The run ends as a failed handover, not as an error, and the question was posted in full.
  expect(result.handoverFailure).toBe("snapshot");
  expect(asked).toEqual([
    { question: "Which color should the button be?", abortedWhilePosting: false },
  ]);
});

test("a handover the runner cannot finish within 2 minutes is reported and the session stays on the runner", async () => {
  const record = await context.item();
  let outcome: unknown;
  const { result, notices } = await context.turn(record, async (command) => {
    const handing = context.backend.handOverItem(record.id);
    await context.next();
    await context.events(command, [{ type: "handover", handedOver: false, reason: "timeout" }]);
    outcome = await handing;
    // The session went on and finished its turn on the same runner.
    writeFileSync(join(context.runner, "result.txt"), "finished");
    context.git(["-C", context.runner, "commit", "-q", "-am", "Finish"]);
    await context.submit(command, {
      candidateSha: context.git(["-C", context.runner, "rev-parse", "HEAD"]),
    });
  });
  expect(outcome).toEqual({ status: "timed_out" });
  expect(result.handedOver).toBeUndefined();
  expect(result.stopReason).toBe("end_turn");
  expect(notices).toContain(
    "A found no safe point to hand this session over within 2 minutes, so it keeps running there.\n",
  );
});

test("a handover that fails after the interrupt is reported with its reason, and the run keeps its session here", async () => {
  const record = await context.item();
  let outcome: unknown;
  const { result, notices } = await context.turn(record, async (command) => {
    const handing = context.backend.handOverItem(record.id);
    await context.next();
    await context.events(command, [
      { type: "handover_interrupted" },
      { type: "handover", handedOver: false, reason: "snapshot" },
    ]);
    outcome = await handing;
    await context.submit(command, { handoverFailure: "snapshot" });
  });
  expect(outcome).toEqual({ status: "failed", reason: "snapshot" });
  expect(result.handedOver).toBeUndefined();
  expect(result.handoverFailure).toBe("snapshot");
  // The session id stays with this runner, so the next turn loads it here.
  expect(result.sessionId).toBe("claude-session");
  expect(notices).toContain(
    "A stopped this session for a move but couldn't save its agent session, so it stays there and goes on with its next turn.\n",
  );
});

test("a handover opens each runner event once while it waits for the outcome", async () => {
  const record = await context.item();
  let opened = 0;
  let clock = 0;
  const handOverItem = createRemoteHandover({
    store: context.db,
    work: {
      ...context.work,
      *openEventSteps(q, row) {
        opened += 1;
        return yield* context.work.openEventSteps(q, row);
      },
    },
    now: () => (clock++, Date.now()),
    pollIntervalMs: 1,
  });
  let outcome: unknown;
  await context.turn(record, async (command) => {
    const handing = handOverItem(record.id);
    await context.next();
    await context.events(command, [{ type: "handover_interrupted" }]);
    await waitFor(() => opened > 0, { what: "the interrupt read" });
    const read = clock;
    await waitFor(() => clock > read + 10, { what: "ten more polls" });
    expect(opened).toBe(1);
    await context.events(command, [{ type: "handover", handedOver: false, reason: "snapshot" }]);
    outcome = await handing;
    await context.submit(command, { handoverFailure: "snapshot" });
  });
  expect(outcome).toEqual({ status: "failed", reason: "snapshot" });
  expect(opened).toBe(2);
});

test("a handover stops waiting once its run's work ended without a result", async () => {
  const record = await context.item();
  const stop = new AbortController();
  let outcome: unknown;
  await context.turn(
    record,
    async (command) => {
      void context.backend.handOverItem(record.id).then((value) => (outcome = value));
      await context.next();
      stop.abort();
      expect(await context.next()).toMatchObject({ type: "cancel", runId: command.runId });
      await loseRunnerWork(context.db, command.runId, command.generation, Date.now());
      await waitFor(() => outcome, { what: "the handover outcome" });
    },
    undefined,
    stop.signal,
    true,
  );
  expect(outcome).toEqual({ status: "unanswered" });
});

test("an item with no running session has nothing to hand over", async () => {
  expect(await context.backend.handOverItem("missing-item")).toEqual({ status: "not_running" });
});

test("a run stopped for the time cap saves its runner's work first, and the restarted turn starts from it", async () => {
  const { db, git, paws, runner } = context;
  const record = await context.item();
  const stop = new AbortController();
  let interval = "";
  let snapshot = "";
  const { result } = await context.turn(
    record,
    async (command) => {
      // The agent commits twice in one long turn and never ends it.
      writeFileSync(join(runner, "contract.ts"), "export type Finding = {};\n");
      git(["-C", runner, "add", "-A"]);
      git(["-C", runner, "commit", "-q", "-m", "Add the findings contract"]);
      interval = git(["-C", runner, "rev-parse", "HEAD"]);
      // An interval checkpoint becomes the item's checkpoint while the turn runs.
      await context.events(command, [{ type: "checkpoint", reason: "interval", sha: interval }]);
      while ((await getWorkItem(db, record.id))?.checkpoint?.wipCommit !== interval) await delay(1);
      writeFileSync(join(runner, "findings.tsx"), "<Findings />\n");
      git(["-C", runner, "add", "-A"]);
      git(["-C", runner, "commit", "-q", "-m", "Show the findings"]);
      writeFileSync(join(runner, "notes.txt"), "next: tests");
      // What the runner publishes: a WIP commit on top of both, with the uncommitted file.
      git(["-C", runner, "add", "-A"]);
      snapshot = git([
        "-C",
        runner,
        "commit-tree",
        git(["-C", runner, "write-tree"]),
        "-p",
        "HEAD",
        "-m",
        "Save work in progress so far",
      ]);
      // The time cap asks in Linear, and Paws stops the agent.
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            awakeMs: sql`${q.t.workItem.maxAwakeMs}`,
            implementMs: sql`${q.t.workItem.maxAwakeMs}`,
          })
          .where(eq(q.t.workItem.id, record.id)),
      );
      expect(await accrueAwake(db, record.id, 0, Date.now())).toMatchObject({
        asked: true,
        stopAgent: true,
      });
      await applyWorkItemEvent(db, record.id, "blocking_question");
      stop.abort();
      expect(await context.next()).toMatchObject({
        type: "checkpoint",
        runId: command.runId,
        generation: command.generation,
      });
      await context.events(command, [{ type: "checkpoint", reason: "stop", sha: snapshot }]);
      // Only then does Paws cancel the run.
      expect(await context.next()).toMatchObject({ type: "cancel", runId: command.runId });
    },
    undefined,
    stop.signal,
    true,
  );
  expect(result?.stopReason ?? "cancelled").toBe("cancelled");
  expect((await getWorkItem(db, record.id))?.checkpoint?.wipCommit).toBe(snapshot);
  const thoughts = await db.run((q) =>
    q.all(
      q.orm
        .select({ payload: q.t.outbox.payload })
        .from(q.t.outbox)
        .where(
          and(
            eq(q.t.outbox.target, "linear"),
            like(q.t.outbox.idempotencyKey, `checkpoint-saved:${record.runId}:%`),
          ),
        ),
    ),
  );
  expect(thoughts.map((row) => row.payload)).toEqual([
    expect.objectContaining({
      kind: "thought",
      body: `Saved the work so far at ${snapshot.slice(0, 7)} before stopping.`,
    }),
  ]);

  // The auto-retry restarts the item; its turn starts from the saved work.
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "running", cancelRequested: 0 })
        .where(eq(q.t.workItem.id, record.id)),
    (q) => q.orm.update(q.t.run).set({ status: "active" }).where(eq(q.t.run.id, record.runId)),
  );
  const restarted = await context.turn(record, async (command) => {
    expect(command.repository.baseSha).toBe(snapshot);
    await context.submit(command, { candidateSha: snapshot });
  });
  expect(restarted.result.stopReason).toBe("end_turn");
  const ref = context.head(record.id);
  expect(git(["--git-dir", paws, "rev-parse", ref])).toBe(snapshot);
  expect(git(["--git-dir", paws, "log", "--format=%s", "-3", ref]).split("\n")).toEqual([
    "Save work in progress so far",
    "Show the findings",
    "Add the findings contract",
  ]);
  expect(git(["--git-dir", paws, "ls-tree", "-r", "--name-only", ref]).split("\n").sort()).toEqual([
    "contract.ts",
    "findings.tsx",
    "notes.txt",
    "result.txt",
  ]);
});

test("a restarted turn whose saved work cannot be fetched fails instead of starting from an older head", async () => {
  const { db } = context;
  const record = await context.item();
  // A checkpoint the runner published that Paws no longer can fetch.
  const lost = "f".repeat(40);
  await saveCheckpoint(db, record.id, {
    phase: "running",
    baseSha: context.base,
    wipCommit: lost,
  });
  const running = context.backend.forItem(record.id)({
    profile: { agent: "claude", model: "model" },
    role: "implementer",
    itemId: `display-${record.id}`,
    runId: record.runId,
    prompt: "Implement fixture",
    worktreePath: join(context.root, "workspace"),
    pawsRoot: context.root,
    networkGit: async () => "",
  });
  await expect(running).rejects.toThrow(`could not restore the saved work at ${lost.slice(0, 7)}`);
  expect(await context.commands(record.runId, "run")).toEqual([]);
  expect((await getWorkItem(db, record.id))?.checkpoint?.wipCommit).toBe(lost);
});

test("a cancelled item's run cannot save work in progress once a newer item holds its branch", async () => {
  const { db, work, runnerId } = context;
  const older = await context.item();
  const newer = `newer-${older.id}`;
  const branch = (id: string, name: string) =>
    seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ branchName: name }).where(eq(q.t.workItem.id, id)),
    );
  await branch(older.id, "paws/eng-7");
  const stop = new AbortController();
  await context.turn(
    older,
    async (command) => {
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, older.id)),
      );
      stop.abort();
      expect(await context.next()).toMatchObject({ type: "checkpoint", runId: command.runId });
      const { runId, generation } = command;
      const { token } = await work.issueGrant({
        runnerId,
        runId,
        commandId: command.id,
        generation,
      });
      const access = { runnerId, runId, generation, token };
      expect((await work.authorizeAsync(access)).branch).toBe("paws/eng-7");
      await insertQueuedItem(db, { id: newer, now: Date.now(), sessionKey: `session-${newer}` });
      await branch(newer, "paws/eng-7");
      await expect(work.authorizeAsync(access)).rejects.toThrow("Run is no longer active.");
      const saved = { type: "checkpoint", reason: "stop", sha: "c".repeat(40) } as const;
      await expect(context.events(command, [saved])).rejects.toThrow("no longer active");
      await branch(newer, "paws/eng-7-done");
      await context.events(command, [{ type: "checkpoint", reason: "stop", dropped: "stopped" }]);
      expect(await context.next()).toMatchObject({ type: "cancel", runId });
    },
    undefined,
    stop.signal,
    true,
  );
});

test("a stop while a handover is under way is cancelled at once, leaving the checkpoint to the handover", async () => {
  const record = await context.item();
  const stop = new AbortController();
  const { result } = await context.turn(
    record,
    async (command) => {
      // The handover waits for a result that never comes; the stop ends the turn first.
      void context.backend.handOverItem(record.id).catch(() => undefined);
      expect(await context.next()).toMatchObject({ type: "handover", runId: command.runId });
      // The handover publishes the WIP commit; a stop checkpoint would race it.
      stop.abort();
      expect(await context.next()).toMatchObject({ type: "cancel", runId: command.runId });
    },
    undefined,
    stop.signal,
    true,
  );
  expect(result?.stopReason ?? "cancelled").toBe("cancelled");
  expect(await context.commands(record.runId, "checkpoint")).toEqual([]);
});
