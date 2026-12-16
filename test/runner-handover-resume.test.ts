import { boundHeartbeat, boundAccountSteps } from "./bound-runner-account";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import {
  bindFixtureAccounts,
  CURRENT_RUNNER_RELEASE,
  offerFixtureModels,
  seedCredential,
} from "./pglite-fixtures";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  JOB_KIND,
  OUT_OF_MEMORY_REASON,
  PawsShutdown,
  RunnerCapacityWait,
  RunnerUnavailableError,
} from "../src/core";
import { candidateRef, mirrorPath, type RunAgentOptions } from "../src/acp";
import { setJournalSink } from "../src/journal";
import { createAgentSessions, createFakeAgentSessionObjects } from "../src/agent-sessions";
import {
  bindAgentAccount,
  bindingAccountHealthSteps,
  createAgentAccount,
  removeAgentAccount,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  enqueueJob,
  getWorkItem,
  getRun,
  insertRun,
  finishCloseoutProgress,
  insertQueuedItem,
  listAgentBindings,
  listRunnerOverview,
  putWorkspaceUser,
  recordLinearInstallation,
  syncWorkspaceMember,
  type Db,
  type Q,
} from "../src/db";
import { askSteps } from "../src/loop";
import { createRunnerControl, createRunnerSessionMoves } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  checksOomRetrySteps,
  createRunnerPlacement,
  runRunnerSteps,
} from "../src/runner-placement";
import { verifyRunnerCommand, type RunnerCommand, type RunnerEvent } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";

setDefaultTimeout(120_000);

type RunCommand = Extract<RunnerCommand, { type: "run" }>;
type Setup = Awaited<ReturnType<typeof setup>>;

async function until<T>(check: () => T | Promise<T>): Promise<T> {
  for (;;) {
    const value = await check();
    if (value) return value;
    await delay(1);
  }
}

function setRunner(db: Db, id: string, values: Partial<Q["t"]["runner"]["$inferInsert"]>) {
  return db.run((q) => q.exec(q.orm.update(q.t.runner).set(values).where(eq(q.t.runner.id, id))));
}

function setAgentReady(db: Db, runnerId: string, ready: number) {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.agentAccount)
        .set({ enabled: ready })
        .where(
          inArray(
            q.t.agentAccount.id,
            q.orm
              .select({ id: q.t.agentAccountBinding.accountId })
              .from(q.t.agentAccountBinding)
              .where(eq(q.t.agentAccountBinding.runnerId, runnerId)),
          ),
        ),
    ),
  );
}

function setWorkItem(db: Db, id: string, values: Partial<Q["t"]["workItem"]["$inferInsert"]>) {
  return db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id))),
  );
}

function endRun(db: Db, id: string) {
  return db.run((q) =>
    q.exec(q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, id))),
  );
}

function insertQuestion(
  db: Db,
  values: {
    itemId: string;
    runId: string;
    sessionId: string;
    body: string;
    status: string;
    answer?: string;
  },
) {
  return db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.question)
        .values({ id: workspaceId(), kind: "agent", createdAt: context.now, ...values }),
    ),
  );
}

function answerQuestion(db: Db, runId: string, answer: string) {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.question)
        .set({ status: "answered", answer })
        .where(eq(q.t.question.runId, runId)),
    ),
  );
}

function openedQuestion(db: Db, runId: string) {
  return db.run((q) =>
    q.one(
      q.orm
        .select({ answer: q.t.question.answer })
        .from(q.t.question)
        .where(eq(q.t.question.runId, runId)),
    ),
  );
}

function questionAnswers(db: Db, runId: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.runnerQuestionAnswer)
        .where(eq(q.t.runnerQuestionAnswer.runId, runId)),
    ),
  );
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "paws-handover-resume-"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-work", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-work",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace.id,
        repository: "fixture/repository",
        teamId: "fixture-team",
      }),
    ),
  );
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
    now: () => now,
  });
  const account = await createAgentAccount(db, {
    ownerUserId: userId,
    workspaceId: workspace.id,
    agent: "claude",
    label: "Shared",
    now,
  });
  await seedCredential(db, account.id, "claude", now);
  const runners: Record<"a" | "b", string> = { a: "", b: "" };
  for (const name of ["a", "b"] as const) {
    const key = await createRunnerKey(join(root, `client-${name}`));
    const pending = { name: name.toUpperCase(), csr: key.csr };
    runners[name] = (
      await control.enroll({
        ...pending,
        token: (await control.createEnrollment(principal, pending)).token,
      })
    ).runnerId;
  }
  for (const runnerId of Object.values(runners))
    await bindAgentAccount(db, {
      userId: userId,
      workspaceId: workspace.id,
      runnerId,
      accountId: account.id,
      now,
    });
  const signing = generateKeyPairSync("ed25519");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: signing.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  boundHeartbeat(db, work);
  const results = createRunnerResults({ store: db, work, now: () => now });
  const health = createRunnerHealth({ store: db, work, now: () => now });
  const sessions = createAgentSessions({
    db,
    work,
    objects: createFakeAgentSessionObjects(),
    key: randomBytes(32),
    now: () => now,
  });
  const git = (args: string[]) => {
    const child = Bun.spawnSync(["/usr/bin/git", ...args], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  // Paws' bare mirror of the repository, and runner A's checkout of the same repository.
  const source = join(root, "source");
  git(["init", "-q", "-b", "main", source]);
  writeFileSync(join(source, "result.txt"), "base");
  git(["-C", source, "add", "."]);
  git(["-C", source, "commit", "-q", "-m", "Base"]);
  const base = git(["-C", source, "rev-parse", "HEAD"]);
  const paws = mirrorPath(root, "fixture", "repository");
  git(["clone", "-q", "--bare", source, paws]);
  const checkout = join(root, "runner-a");
  git(["clone", "-q", source, checkout]);
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db, now),
    work,
    results,
    health,
    now: () => now,
    pollIntervalMs: 1,
    placement: createRunnerPlacement({ store: db, now: () => now }),
    async fetchCandidate(candidate) {
      git(["-C", candidate.mirror, "fetch", "-q", checkout, candidate.candidateSha]);
      git(["-C", candidate.mirror, "update-ref", candidate.ref, candidate.candidateSha]);
    },
  });
  const accountBindings = new Set<string>();
  const seen = new Set<string>();
  const runCommands = new Map<string, RunCommand>();
  /** The next command for `runnerId`, or null once `attempts` polls found none. */
  async function next(runnerId: string, attempts = Infinity) {
    for (let index = 0; index < attempts; index++) {
      for (const envelope of await work.commands(runnerId)) {
        const verified = verifyRunnerCommand(envelope, {
          accountBindings,
          trustedKeys: new Map([["fixture", signing.publicKey]]),
          runnerId,
          workspaceId: workspace.id,
          now,
          allowedRepositories: ["fixture/repository"],
          claimCommand: (id) => !seen.has(id) && Boolean(seen.add(id)),
        });
        if (!verified.ok) throw new Error(JSON.stringify(verified));
        if (verified.ok) {
          await work.acknowledge(runnerId, verified.command.id);
          if (verified.command.type === "run")
            runCommands.set(
              `${verified.command.runId}:${verified.command.generation}`,
              verified.command,
            );
          return verified.command;
        }
      }
      await delay(1);
    }
    return null;
  }
  const grant = async (command: RunCommand, runnerId: string) =>
    (
      await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      })
    ).token;
  async function events(command: RunCommand, runnerId: string, list: RunnerEvent[]) {
    const token = await grant(command, runnerId);
    const after =
      (
        await db.run((q) =>
          q.one(
            q.orm
              .select({ sequence: q.t.runnerWork.lastSequence })
              .from(q.t.runnerWork)
              .where(
                and(
                  eq(q.t.runnerWork.runId, command.runId),
                  eq(q.t.runnerWork.generation, command.generation),
                ),
              ),
          ),
        )
      )?.sequence ?? 0;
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
    runnerId: string,
    extra: {
      handedOver?: true;
      candidateSha?: string;
      stopReason?: "error";
      errorMessage?: string;
      failureReason?: "out_of_memory" | "worker_stalled";
    },
  ) {
    await results.submit({
      runnerId,
      runId: command.runId,
      generation: command.generation,
      token: await grant(command, runnerId),
      result: {
        executionId: workspaceId(),
        commandId: command.id,
        account: command.account,
        role: "implementer",
        stopReason: extra.handedOver ? "cancelled" : "end_turn",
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
  /**
   * Runner A commits its worktree, seals the session at that commit and ends handed over. With
   * `handover`, A already took the handover command.
   */
  async function handOver(command: RunCommand, handover?: RunnerCommand | null) {
    handover ??= await next(runners.a);
    expect(handover).toMatchObject({ type: "handover", runId: command.runId });
    writeFileSync(join(checkout, "result.txt"), `half done in ${command.runId}`);
    git(["-C", checkout, "commit", "-q", "-am", "Save work in progress"]);
    const wip = git(["-C", checkout, "rev-parse", "HEAD"]);
    const access = {
      runnerId: runners.a,
      runId: command.runId,
      token: await grant(command, runners.a),
    };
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
    await events(command, runners.a, [{ type: "handover", handedOver: true }]);
    await submit(command, runners.a, { handedOver: true, candidateSha: wip });
    return wip;
  }
  // A handed-over run waits for a runner until it stops, so every test stops its runs.
  const turns = new Set<{ stop: AbortController; running: Promise<unknown> }>();
  let sequence = 0;
  /**
   * Both runners active, online and signed in to Claude; only A is free until `start` places.
   * With `alongside`, the runs already active keep running.
   */
  async function item(alongside = false) {
    if (!alongside) {
      git(["-C", checkout, "reset", "-q", "--hard", base]);
      await db.run(function* (q) {
        yield* q.exec(
          q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.status, "active")),
        );
        yield* q.exec(q.orm.delete(q.t.runnerCapacity));
      });
    }
    for (const runnerId of Object.values(runners)) {
      await setRunner(db, runnerId, { status: "active", ownerUserId: userId });
      await work.heartbeat(runnerId);
      await db.run(function* (q) {
        yield* q.exec(
          q.orm
            .insert(q.t.runnerHostStatus)
            .values({ runnerId, runnerVersion: CURRENT_RUNNER_RELEASE, reportedAt: now })
            .onConflictDoUpdate({
              target: q.t.runnerHostStatus.runnerId,
              set: { runnerVersion: CURRENT_RUNNER_RELEASE },
            }),
        );
        yield* q.exec(
          q.orm.delete(q.t.runnerAgentPolicy).where(eq(q.t.runnerAgentPolicy.runnerId, runnerId)),
        );
        yield* q.exec(q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "claude" }));
        yield* q.exec(q.orm.delete(q.t.runnerAgent).where(eq(q.t.runnerAgent.runnerId, runnerId)));
        yield* q.exec(
          q.orm.insert(q.t.runnerAgent).values({
            runnerId,
            agent: "claude",
            version: "2.1.7",
            status: "current",
            reportedAt: now,
          }),
        );
      });
    }
    for (const runnerId of Object.values(runners)) {
      await bindFixtureAccounts(db, runnerId, "claude");
      await offerFixtureModels(db, runnerId, "claude", ["model", "reviewer-model"]);
      accountBindings.add((await db.run((q) => boundAccountSteps(q, runnerId))).bindingId);
    }
    for (const runnerId of Object.values(runners)) await setAgentReady(db, runnerId, 1);
    const id = `item-${++sequence}`;
    git(["--git-dir", paws, "update-ref", candidateRef(`display-${id}`), base]);
    const sessionKey = `session-${sequence}`;
    const record = await insertQueuedItem(db, { id, now, sessionKey });
    const { run } = await beginImplementRun(db, id, now);
    await recordLinearInstallation(db, {
      organizationId: "fixture-work",
      oauthClientId: "fixture-app",
      appUserId: "app-user",
      sessionId: sessionKey,
      teamId: "fixture-team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, sessionKey, record.delegationId, {
      actorId: "owner",
    });
    await setWorkItem(db, id, { ownerUserId: userId });
    await bindWorkItemRepository(db, id, {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
    });
    return { id, runId: run.id, sessionKey };
  }
  /** One turn of `record`, which runs until a runner finishes it or `stop` aborts it. */
  function turn(
    record: { id: string; runId: string },
    notices: string[],
    question?:
      | "answered"
      | "open"
      | "stale"
      | "waiting"
      | ((request: { question: string }, signal: AbortSignal) => Promise<{ answer: string }>),
    hostTools?: RunAgentOptions["hostTools"],
    addRepositories?: true,
  ) {
    const stop = new AbortController();
    const running = backend
      .forItem(record.id)({
        profile: { agent: "claude", model: "model" },
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: record.runId,
        prompt: "Implement fixture",
        worktreePath: join(root, "workspace"),
        pawsRoot: root,
        networkGit: async () => "",
        signal: stop.signal,
        ...(hostTools ? { hostTools } : {}),
        ...(addRepositories ? { addRepositories } : {}),
        ...(question
          ? {
              askTeam: {
                // The question store records the question, answered or still open.
                async ask(request: { question: string }) {
                  if (question === "stale") throw new Error("Question owner is stale");
                  if (question === "waiting")
                    return await new Promise<never>((_, reject) =>
                      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), {
                        once: true,
                      }),
                    );
                  if (typeof question === "function") return question(request, stop.signal);
                  await insertQuestion(db, {
                    itemId: record.id,
                    runId: record.runId,
                    sessionId: `session-${record.id}`,
                    body: request.question,
                    status: question,
                    ...(question === "answered" ? { answer: "Use the default." } : {}),
                  });
                  return { answer: "Use the default." };
                },
              },
            }
          : {}),
        onEvent(event) {
          if (event.type === "progress") notices.push(event.text);
        },
      })
      .catch((error: unknown) => error);
    turns.add({ stop, running });
    return { running, stop };
  }
  /**
   * Starts a turn on A, which says something and is then handed over. `B` is paused until the
   * turn lands on A, then `whileMoving` sets it up before Paws looks for another runner. With
   * `question`, A asks first and the question is answered or still open at the handover.
   */
  async function handOverTurn(
    whileMoving: (
      record: Awaited<ReturnType<typeof item>>,
      command: RunCommand,
    ) => Promise<unknown> = async () => {},
    question?: "answered" | "open",
  ) {
    const record = await item();
    const notices: string[] = [];
    const prompts: string[] = [];
    await setRunner(db, runners.b, { status: "paused" });
    const { running, stop } = turn(record, notices, question);
    const onA = (await next(runners.a)) as RunCommand;
    prompts.push(onA.prompt);
    await setRunner(db, runners.b, { status: "active" });
    await whileMoving(record, onA);
    await events(onA, runners.a, [
      ...(question ? [{ type: "question" as const, text: "Which delimiter?", options: [] }] : []),
      {
        type: "activity",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The parser handles headers; rows are next." },
        },
      },
    ]);
    if (question) await until(() => openedQuestion(db, record.runId));
    const handing = backend.handOverItem(record.id);
    const wip = await handOver(onA);
    expect(await handing).toEqual({ status: "handed_over", wipCommit: wip });
    return { record, onA, wip, notices, prompts, running, stop };
  }
  return {
    db,
    now,
    root,
    base,
    git,
    runners,
    backend,
    results,
    work,
    accountBindings,
    async answers(command: RunCommand, after = 0) {
      return results.answers({
        runnerId: runners.a,
        runId: command.runId,
        generation: command.generation,
        token: await grant(command, runners.a),
        after,
      });
    },
    grant,
    principal,
    workspaceId: workspace.id,
    item,
    handOver,
    next,
    events,
    submit,
    handOverTurn,
    turn,
    async stopAll() {
      const stopping = [...turns];
      turns.clear();
      for (const { stop } of stopping) stop.abort();
      const routes = [...moveRoutes];
      moveRoutes.clear();
      for (const { stop } of routes) stop.abort();
      const stopped = { done: false };
      const settling = Promise.allSettled([
        ...stopping.map(({ running }) => running),
        ...routes.map(({ settled }) => settled()),
      ]).finally(() => {
        stopped.done = true;
      });
      try {
        while (!stopped.done)
          for (const runnerId of Object.values(runners)) {
            const command = await next(runnerId, 1);
            if (command?.type === "checkpoint") {
              const active = runCommands.get(`${command.runId}:${command.generation}`);
              if (active)
                await events(active, runnerId, [{ type: "checkpoint", reason: "stop", sha: base }]);
            }
            const key =
              (command?.type === "cancel" || command?.type === "handover") &&
              `${command.runId}:${command.generation}`;
            const cancelled = key && runCommands.get(key);
            if (key && cancelled) runCommands.delete(key);
            if (cancelled)
              await grant(cancelled, runnerId)
                .then((token) =>
                  results.submit({
                    runnerId,
                    runId: cancelled.runId,
                    generation: cancelled.generation,
                    token,
                    result: {
                      executionId: workspaceId(),
                      commandId: cancelled.id,
                      account: cancelled.account,
                      role: "implementer",
                      stopReason: "cancelled",
                      timedOut: false,
                      cancelled: true,
                      authRequired: false,
                      agentExited: true,
                    },
                  }),
                )
                .catch(() => {});
          }
        await settling;
      } finally {
        await db.run((q) =>
          q.exec(
            q.orm
              .update(q.t.runnerCommand)
              .set({ acknowledgedAt: now })
              .where(isNull(q.t.runnerCommand.acknowledgedAt)),
          ),
        );
      }
    },
    async cleanup() {
      await close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let context: Setup;
const moveRoutes = new Set<{ stop: AbortController; settled(): Promise<void> }>();
beforeAll(async () => {
  context = await setup();
});
afterEach(() => context.stopAll());
afterAll(async () => {
  try {
    await context.stopAll();
  } finally {
    await context.cleanup();
  }
});

test("a handed-over session continues on the second runner from its WIP commit, with its conversation", async () => {
  const { runners } = context;
  const { record, onA, wip, notices, running } = await context.handOverTurn(
    async (moving, command) => {
      const identity = {
        taskId: moving.id,
        base: command.repository.baseSha,
        head: command.repository.baseSha,
        policyDigest: "policy",
        policyPath: null,
      };
      await finishCloseoutProgress(context.db, moving.id, identity, "rejected", Date.now());
    },
  );
  const onB = (await context.next(runners.b)) as RunCommand;
  // Same run, next generation, from the WIP commit, restoring the session A sealed there.
  expect(onB.runId).toBe(onA.runId);
  expect(onB.generation).toBe(onA.generation + 1);
  expect(onB.repository.baseSha).toBe(wip);
  expect(onB.restoreSession).toMatchObject({
    generation: onA.generation,
    sessionId: "claude-session",
  });
  expect(onB.resumeSessionId).toBe("claude-session");
  expect(onB.prompt).toContain("Implement fixture");
  expect(onB.prompt).not.toContain("The parser handles headers; rows are next.");
  expect(onB.prompt).toContain("Recovery note");
  expect(onB.prompt).toContain("Latest Closeout outcome: rejected");
  expect(onB.prompt).toContain(`Workspace WIP commit: ${wip}`);
  expect(onB.prompt).toContain("Paws moved this session to another runner");
  await context.events(onB, runners.b, [{ type: "session_restore", restored: true }]);
  await context.submit(onB, runners.b, { candidateSha: wip });
  const result = await running;
  expect(result).toMatchObject({ stopReason: "end_turn", candidateSha: wip });
  expect((await getWorkItem(context.db, record.id))?.checkpoint?.wipCommit).toBe(wip);
  expect(notices.filter((notice) => notice.startsWith("Moved"))).toEqual([
    `Moved from A to B. Continuing the agent's session from turn ${onA.generation}.\n`,
  ]);
  expect(notices.some((notice) => notice.startsWith("Waiting"))).toBe(false);
});

test("a reviewer after a moved session never carries the implementer's native session", async () => {
  const { runners } = context;
  const { record, wip, running } = await context.handOverTurn();
  const onB = (await context.next(runners.b)) as RunCommand;
  expect(onB.restoreSession).toBeDefined();
  await context.events(onB, runners.b, [{ type: "session_restore", restored: true }]);
  await context.submit(onB, runners.b, { candidateSha: wip });
  await running;
  const stop = new AbortController();
  const reviewing = context.backend
    .forItem(record.id)({
      profile: { agent: "claude", model: "reviewer-model" },
      role: "reviewer",
      readOnly: true,
      itemId: `display-${record.id}`,
      runId: `rev-${record.id}-1`,
      prompt: "Review fixture",
      worktreePath: join(context.root, "workspace"),
      pawsRoot: context.root,
      signal: stop.signal,
    })
    .catch((error: unknown) => {
      console.error(error);
      return error;
    });
  let review: RunnerCommand | null = null;
  for (let index = 0; index < 50 && !review; index++)
    review = (await context.next(runners.a, 20)) ?? (await context.next(runners.b, 20)) ?? null;
  stop.abort();
  await reviewing;
  for (const runner of [runners.a, runners.b]) while (await context.next(runner, 20));
  expect(review?.type).toBe("review");
  expect(review).not.toHaveProperty("restoreSession");
  expect(review).not.toHaveProperty("resumeSessionId");
});

test("with no eligible runner the session waits, says why once, and moves when one fits", async () => {
  const { db, runners } = context;
  const { onA, wip, notices, running } = await context.handOverTurn(() =>
    setAgentReady(db, runners.b, 0),
  );
  // Neither runner gets the work while B is signed out, and the run does not fail.
  expect(await context.next(runners.b, 300)).toBeNull();
  expect(await context.next(runners.a, 10)).toBeNull();
  expect(notices.filter((notice) => notice.startsWith("Waiting"))).toEqual([
    "Waiting to move this session from A: Sign in to Claude on another runner. Paws moves it as soon as a runner fits.\n",
  ]);
  expect(await Promise.race([running, delay(1, "waiting")])).toBe("waiting");
  await setAgentReady(db, runners.b, 1);
  const onB = (await context.next(runners.b)) as RunCommand;
  expect(onB.runId).toBe(onA.runId);
  expect(onB.repository.baseSha).toBe(wip);
  await context.submit(onB, runners.b, { candidateSha: wip });
  expect(await running).toMatchObject({ stopReason: "end_turn", candidateSha: wip });
  expect(notices.filter((notice) => notice.startsWith("Waiting"))).toHaveLength(1);
});

test("a run that stops while it waits for a runner ends with the stop, not a failure", async () => {
  const { db, runners } = context;
  const { running, stop, notices } = await context.handOverTurn(() =>
    setRunner(db, runners.b, { status: "paused" }),
  );
  await until(() => notices.some((notice) => notice.startsWith("Waiting")));
  expect(notices.filter((notice) => notice.startsWith("Waiting"))).toEqual([
    "Waiting to move this session from A: No other runner is online. Paws moves it as soon as a runner fits.\n",
  ]);
  stop.abort();
  const error = await running;
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).name).toBe("AbortError");
});

const SKILLS_FAULT =
  "Run failed during agent: Error: EACCES: permission denied, scandir '/var/lib/paws-agent/.paws-accounts/binding/.paws-skills/versions/e70479e6/.codex/skills'";

function skillsFaults(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ runnerId: q.t.agentAccountHealth.runnerId })
        .from(q.t.agentAccountHealth)
        .where(eq(q.t.agentAccountHealth.state, "runner_fault")),
    ),
  );
}

function expireSkillsFaults(db: Db) {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.agentAccountHealth)
        .set({ observedAt: context.now - 2, nextCheckAt: context.now - 1 })
        .where(eq(q.t.agentAccountHealth.state, "runner_fault")),
    ),
  );
}

async function faultOnA() {
  const { db, runners } = context;
  const record = await context.item();
  const notices: string[] = [];
  await setRunner(db, runners.b, { status: "paused" });
  const first = context.turn(record, notices);
  const onA = (await context.next(runners.a)) as RunCommand;
  return { record, notices, first, onA };
}

test("a runner that can't read its skills folder is refused until its health row clears", async () => {
  const { db, runners } = context;
  const { record, first, onA } = await faultOnA();
  await setRunner(db, runners.b, { status: "active" });
  await context.submit(onA, runners.a, { stopReason: "error", errorMessage: SKILLS_FAULT });
  const moved = (await context.next(runners.b)) as RunCommand;
  expect(moved.runId).toBe(record.runId);
  await context.submit(moved, runners.b, { candidateSha: context.base });
  expect(await first.running).toMatchObject({ stopReason: "end_turn" });
  expect(await skillsFaults(db)).toEqual([{ runnerId: runners.a }]);
  const second = await context.item();
  const secondTurn = context.turn(second, []);
  const onB = (await context.next(runners.b)) as RunCommand;
  expect(onB.runId).toBe(second.runId);
  expect(await context.next(runners.a, 20)).toBeNull();
  await context.submit(onB, runners.b, { candidateSha: context.base });
  expect(await secondTurn.running).toMatchObject({ stopReason: "end_turn" });
  await expireSkillsFaults(db);
  const third = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const thirdTurn = context.turn(third, []);
  const backOnA = (await context.next(runners.a)) as RunCommand;
  expect(backOnA.runId).toBe(third.runId);
  await context.submit(backOnA, runners.a, { candidateSha: context.base });
  expect(await thirdTurn.running).toMatchObject({ stopReason: "end_turn" });
  expect(await skillsFaults(db)).toEqual([]);
});

test("with a skills fault on the only runner the turn waits for it without a usage-limit pause", async () => {
  const { db, runners } = context;
  const { record, notices, first, onA } = await faultOnA();
  try {
    await setRunner(db, runners.b, { revokedAt: context.now, status: "revoked" });
    await context.submit(onA, runners.a, { stopReason: "error", errorMessage: SKILLS_FAULT });
    const waited = await first.running;
    expect(waited).toBeInstanceOf(RunnerCapacityWait);
    expect((waited as RunnerCapacityWait).runnerFault).toBe(true);
    expect((waited as Error).message).toContain("can't read the agent account's skills folder");
    expect(notices.some((notice) => /usage limit|quota/i.test(notice))).toBe(false);
    await expireSkillsFaults(db);
    const again = context.turn(record, []);
    const repaired = (await context.next(runners.a)) as RunCommand;
    expect(repaired.runId).toBe(record.runId);
    await context.submit(repaired, runners.a, { candidateSha: context.base });
    expect(await again.running).toMatchObject({ stopReason: "end_turn" });
    expect(await skillsFaults(db)).toEqual([]);
  } finally {
    await setRunner(db, runners.b, { revokedAt: null, status: "active" });
  }
});

test("a session whose question was answered still moves to another runner", async () => {
  const { runners } = context;
  const { onA, wip, running } = await context.handOverTurn(undefined, "answered");
  const onB = (await context.next(runners.b)) as RunCommand;
  expect(onB.runId).toBe(onA.runId);
  expect(onB.repository.baseSha).toBe(wip);
  expect(onB.prompt).toContain("Which delimiter?");
  expect(onB.prompt).toContain("Answer: Use the default.");
  await context.submit(onB, runners.b, { candidateSha: wip });
  expect(await running).toMatchObject({ stopReason: "end_turn", candidateSha: wip });
});

test("a session still waiting on its question keeps it and does not move", async () => {
  const { runners } = context;
  const { running } = await context.handOverTurn(undefined, "open");
  expect(await running).toMatchObject({ handedOver: true });
  expect(await context.next(runners.b, 50)).toBeNull();
});

test("a runner is told to end the turn at a question", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { running } = context.turn(record, [], "open");
  const onA = (await context.next(runners.a)) as RunCommand;
  expect(onA.questionEndsTurn).toBe(true);
  await context.submit(onA, runners.a, { candidateSha: context.base });
  expect(await running).toMatchObject({ stopReason: "end_turn" });
});

test("a question that cannot be asked keeps the turn's work as a WIP commit before the cancel", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { running } = context.turn(record, [], "stale");
  const onA = (await context.next(runners.a)) as RunCommand;
  await context.events(onA, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
  ]);
  const checkpoint = await context.next(runners.a);
  expect(checkpoint).toMatchObject({ type: "checkpoint", runId: onA.runId });
  const wip = "a".repeat(40);
  await context.events(onA, runners.a, [{ type: "checkpoint", reason: "stop", sha: wip }]);
  expect(await context.next(runners.a)).toMatchObject({ type: "cancel", runId: onA.runId });
  expect(await running).toMatchObject({ message: "Question owner is stale" });
  expect((await getWorkItem(db, record.id))?.checkpoint?.wipCommit).toBe(wip);
});

test("a Paws shutdown while the run waits on its question keeps the turn's work before the cancel", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { running, stop } = context.turn(record, [], "waiting");
  const onA = (await context.next(runners.a)) as RunCommand;
  await context.events(onA, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
  ]);
  await until(() =>
    db.run((q) =>
      q.one(
        q.orm
          .select({ runId: q.t.runnerWork.runId })
          .from(q.t.runnerWork)
          .where(and(eq(q.t.runnerWork.runId, onA.runId), gt(q.t.runnerWork.consumedSequence, 0))),
      ),
    ),
  );
  await setWorkItem(db, record.id, { state: "awaiting_input" });
  stop.abort(new PawsShutdown());
  expect(await context.next(runners.a)).toMatchObject({ type: "checkpoint", runId: onA.runId });
  const wip = "b".repeat(40);
  await context.events(onA, runners.a, [{ type: "checkpoint", reason: "stop", sha: wip }]);
  expect(await context.next(runners.a)).toMatchObject({ type: "cancel", runId: onA.runId });
  await running;
  expect((await getWorkItem(db, record.id))?.checkpoint?.wipCommit).toBe(wip);
});

test("after a restart the handed-over run still avoids the runner it left and waits", async () => {
  const { db, runners } = context;
  const { record, onA, wip, notices, stop, running } = await context.handOverTurn(() =>
    setRunner(db, runners.b, { status: "paused" }),
  );
  await until(() => notices.some((notice) => notice.startsWith("Waiting")));
  // Paws stops while the run waits; a new call knows nothing of the first one.
  stop.abort();
  await running;
  const again: string[] = [];
  const resumed = context.turn(record, again);
  // A is active and online, yet the run neither returns to it nor fails.
  expect(await context.next(runners.a, 300)).toBeNull();
  await until(() => again.length > 0);
  expect(again.filter((notice) => notice.startsWith("Waiting"))).toEqual([
    "Waiting to move this session from A: No other runner is online. Paws moves it as soon as a runner fits.\n",
  ]);
  await setRunner(db, runners.b, { status: "active" });
  const onB = (await context.next(runners.b)) as RunCommand;
  expect(onB.runId).toBe(onA.runId);
  expect(onB.repository.baseSha).toBe(wip);
  await context.submit(onB, runners.b, { candidateSha: wip });
  expect(await resumed.running).toMatchObject({ stopReason: "end_turn", candidateSha: wip });
});

test("a checks command after a handover waits for a busy runner's slot and records no move", async () => {
  const { db, runners } = context;
  const { record, notices, stop, running } = await context.handOverTurn(() =>
    setRunner(db, runners.b, { status: "paused" }),
  );
  await until(() => notices.some((notice) => notice.startsWith("Waiting")));
  const moves = (runId: string) =>
    db.run((q) =>
      q.all(
        q.orm
          .select({ status: q.t.runnerSessionMove.status })
          .from(q.t.runnerSessionMove)
          .where(eq(q.t.runnerSessionMove.runId, runId)),
      ),
    );
  expect(await moves(record.runId)).toEqual([{ status: "waiting" }]);
  stop.abort();
  await running;
  const other = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const busy = context.turn(other, []);
  let onA = await context.next(runners.a);
  while (onA?.type !== "run" || onA.runId !== other.runId) onA = await context.next(runners.a);
  await db.run((q) =>
    q.exec(q.orm.update(q.t.run).set({ status: "active" }).where(eq(q.t.run.id, record.runId))),
  );
  await setWorkItem(db, record.id, { state: "verifying" });
  const checksRunId = `checks-command-${record.id}-1`;
  const checks = (signal: AbortSignal) =>
    context.backend
      .forItem(record.id)({
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: checksRunId,
        prompt: "",
        checksCommand: { rulecheckMode: "shadow" },
        checkpoint: false,
        mainSha: context.base,
        worktreePath: join(context.root, "workspace"),
        pawsRoot: context.root,
        networkGit: async () => "",
        signal,
      })
      .catch((error: unknown) => error);
  expect(await checks(new AbortController().signal)).toBeInstanceOf(RunnerCapacityWait);
  expect(await moves(checksRunId)).toEqual([]);
  await setRunner(db, runners.a, { status: "paused" });
  expect(await checks(new AbortController().signal)).toBeInstanceOf(RunnerCapacityWait);
  await setRunner(db, runners.a, { status: "active" });
  await context.submit(onA, runners.a, { candidateSha: context.base });
  expect(await busy.running).toMatchObject({ stopReason: "end_turn" });
  await endRun(db, other.runId);
  const placed = checks(new AbortController().signal);
  let command = await context.next(runners.a);
  while (command?.type !== "checks") command = await context.next(runners.a);
  expect(command).toMatchObject({ type: "checks", runId: record.runId });
  expect(await moves(checksRunId)).toEqual([]);
  await context.submit(command as unknown as RunCommand, runners.a, {});
  expect(await placed).toMatchObject({ stopReason: "end_turn" });
  expect(await moves(checksRunId)).toEqual([]);
});

async function sizedChecks(
  sizes: { a: number; b: number },
  body: (
    record: Awaited<ReturnType<typeof context.item>>,
    checks: () => Promise<unknown>,
  ) => Promise<void>,
) {
  const { db, runners } = context;
  const setHost = (runnerId: string, cpuCount: number | null) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ cpuCount, memoryTotalBytes: cpuCount === null ? null : 64 * 1024 ** 3 })
          .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
      ),
    );
  const { record, running, onA } = await runningOnA();
  await finish(onA, running);
  await setHost(runners.a, sizes.a);
  await setHost(runners.b, sizes.b);
  await setWorkItem(db, record.id, { state: "verifying" });
  const checks = () =>
    context.backend
      .forItem(record.id)({
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: `checks-command-${record.id}-sized`,
        prompt: "",
        checksCommand: { rulecheckMode: "shadow" },
        testNeed: async () => ({ checks: ["test"], cpus: 4, memoryGb: 8 }),
        checkpoint: false,
        mainSha: context.base,
        worktreePath: join(context.root, "workspace"),
        pawsRoot: context.root,
        networkGit: async () => "",
        signal: new AbortController().signal,
      })
      .catch((error: unknown) => error);
  try {
    await body(record, checks);
  } finally {
    await setHost(runners.a, null);
    await setHost(runners.b, null);
  }
}

async function nextChecks(runnerId: string) {
  let command = await context.next(runnerId);
  while (command?.type !== "checks") command = await context.next(runnerId);
  return command as unknown as RunCommand;
}

async function checksOn(runnerId: string, runId: string, placed: Promise<unknown>) {
  const command = await Promise.race([nextChecks(runnerId), placed]);
  expect(command).toMatchObject({ type: "checks", runId });
  await context.submit(command as RunCommand, runnerId, {});
  expect(await placed).toMatchObject({ stopReason: "end_turn" });
  return command as RunCommand;
}

test("a checks command on a runner too small for the test check waits for and runs on one that fits", async () => {
  const { db, runners } = context;
  await sizedChecks({ a: 4, b: 16 }, async (record, checks) => {
    const other = await context.item();
    await setRunner(db, runners.a, { status: "paused" });
    const busy = context.turn(other, []);
    let onB = await context.next(runners.b);
    while (onB?.type !== "run" || onB.runId !== other.runId) onB = await context.next(runners.b);
    await setRunner(db, runners.a, { status: "active" });
    await db.run((q) =>
      q.exec(q.orm.update(q.t.run).set({ status: "active" }).where(eq(q.t.run.id, record.runId))),
    );
    const waited = await checks();
    expect(waited).toBeInstanceOf(RunnerCapacityWait);
    expect((waited as RunnerCapacityWait).runnerIds).toEqual(
      expect.arrayContaining([runners.a, runners.b]),
    );
    expect(await context.next(runners.a, 1)).toBeNull();
    await context.submit(onB, runners.b, { candidateSha: context.base });
    expect(await busy.running).toMatchObject({ stopReason: "end_turn" });
    await endRun(db, other.runId);
    await checksOn(runners.b, record.runId, checks());
  });
});

test("a checks command moved for test capacity leaves the scheduler slot and the session pin on its runner", async () => {
  const { db, runners } = context;
  await sizedChecks({ a: 4, b: 16 }, async (record, checks) => {
    const jobId = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: record.id, admissionRunnerId: runners.a },
      runAt: 0,
      now: 0,
    });
    try {
      await db.run((q) =>
        q.exec(
          q.orm.insert(q.t.schedulerAdmission).values({
            ...{ itemId: record.id, jobId, projectKey: "p", repositoryKey: "r" },
            ...{ paths: [], hot: 0, createdAt: 0 },
          }),
        ),
      );
      const { id } = await checksOn(runners.b, record.runId, checks());
      const row = await db.run((q) =>
        q.one(q.orm.select().from(q.t.job).where(eq(q.t.job.id, jobId))),
      );
      expect(row?.payload).toMatchObject({ admissionRunnerId: runners.a });
      const pin = () =>
        db.run((q) =>
          runRunnerSteps(q, {
            ...{ itemId: record.id, runId: record.runId },
            ...{ continuesSession: true, sessionRunnerId: runners.a },
          }),
        );
      expect(await pin()).toEqual({ pinnedRunnerId: runners.a });
      await db.run(function* (q) {
        const { runnerCommand: c, runnerWork: w } = q.t;
        const check = yield* q.one(q.orm.select().from(c).where(eq(c.id, id)));
        const review = { ...check!, ordinal: undefined, id: `${id}-review`, kind: "review" };
        yield* q.exec(q.orm.insert(c).values(review));
        yield* q.exec(
          q.orm.update(w).set({ commandId: review.id }).where(eq(w.runId, record.runId)),
        );
      });
      expect(await pin()).toEqual({ pinnedRunnerId: runners.a });
    } finally {
      await db.run(function* (q) {
        const { schedulerAdmission: admission, job } = q.t;
        yield* q.exec(q.orm.delete(admission).where(eq(admission.jobId, jobId)));
        yield* q.exec(q.orm.delete(job).where(eq(job.id, jobId)));
      });
    }
  });
});

test.each([
  ["a runner that fits keeps its checks", 16, null],
  ["with no runner that fits, the checks stay and the journal says why", 5, "3 CPUs / 60 GB"],
] as const)("%s", async (_name, b, largest) => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await sizedChecks({ a: b === 16 ? 16 : 4, b }, async (record, checks) => {
      await checksOn(context.runners.a, record.runId, checks());
    });
    expect(lines.filter((line) => line.includes("Closeout check test needs"))).toEqual(
      largest
        ? [
            expect.stringContaining(
              `needs 4 CPUs / 8 GB but the largest runner test capacity is ${largest}`,
            ),
          ]
        : [],
    );
  } finally {
    restore();
  }
});

test("a checks command retrying after runner OOM moves to a larger runner, waits if it is busy, and leaves the session pin on its runner", async () => {
  const { db, runners } = context;
  const setMemory = (runnerId: string, memoryGb: number | null) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ memoryTotalBytes: memoryGb === null ? null : memoryGb * 1024 ** 3 })
          .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
      ),
    );
  const { record, running, onA } = await runningOnA();
  await finish(onA, running);
  await setMemory(runners.a, 8);
  await setMemory(runners.b, 32);
  await setWorkItem(db, record.id, { state: "verifying" });
  const checks = () =>
    context.backend
      .forItem(record.id)({
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: `checks-command-${record.id}-oom-retry`,
        prompt: "",
        checksCommand: { rulecheckMode: "shadow" },
        checksLargerThanRunnerId: runners.a,
        checkpoint: false,
        mainSha: context.base,
        worktreePath: join(context.root, "workspace"),
        pawsRoot: context.root,
        networkGit: async () => "",
        signal: new AbortController().signal,
      })
      .catch((error: unknown) => error);
  try {
    const other = await context.item();
    await setRunner(db, runners.a, { status: "paused" });
    const busy = context.turn(other, []);
    let onB = await context.next(runners.b);
    while (onB?.type !== "run" || onB.runId !== other.runId) onB = await context.next(runners.b);
    await setRunner(db, runners.a, { status: "active" });
    await db.run((q) =>
      q.exec(q.orm.update(q.t.run).set({ status: "active" }).where(eq(q.t.run.id, record.runId))),
    );
    const waited = await checks();
    expect(waited).toBeInstanceOf(RunnerCapacityWait);
    expect((waited as RunnerCapacityWait).runnerIds).toEqual([runners.b]);
    expect(await context.next(runners.a, 1)).toBeNull();
    await context.submit(onB, runners.b, { candidateSha: context.base });
    expect(await busy.running).toMatchObject({ stopReason: "end_turn" });
    await endRun(db, other.runId);
    await checksOn(runners.b, record.runId, checks());
    expect(
      await db.run((q) =>
        runRunnerSteps(q, {
          itemId: record.id,
          runId: record.runId,
          continuesSession: true,
          sessionRunnerId: runners.a,
        }),
      ),
    ).toEqual({ pinnedRunnerId: runners.a });
  } finally {
    await setMemory(runners.a, null);
    await setMemory(runners.b, null);
  }
});

test("a checks command retrying after runner OOM fails with RunnerUnavailableError when no larger runner is eligible", async () => {
  const { db, runners } = context;
  const setMemory = (runnerId: string, memoryGb: number | null) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ memoryTotalBytes: memoryGb === null ? null : memoryGb * 1024 ** 3 })
          .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
      ),
    );
  const { record, running, onA } = await runningOnA();
  await finish(onA, running);
  await setWorkItem(db, record.id, { state: "verifying" });
  const checks = () =>
    context.backend
      .forItem(record.id)({
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: `checks-command-${record.id}-oom-none`,
        prompt: "",
        checksCommand: { rulecheckMode: "shadow" },
        checksLargerThanRunnerId: runners.a,
        checkpoint: false,
        mainSha: context.base,
        worktreePath: join(context.root, "workspace"),
        pawsRoot: context.root,
        networkGit: async () => "",
        signal: new AbortController().signal,
      })
      .catch((error: unknown) => error);
  try {
    await setMemory(runners.a, 8);
    await setMemory(runners.b, 8);
    expect(await checks()).toBeInstanceOf(RunnerUnavailableError);
    await setMemory(runners.b, 32);
    await setRunner(db, runners.b, { status: "paused" });
    expect(await checks()).toBeInstanceOf(RunnerUnavailableError);
  } finally {
    await setRunner(db, runners.b, { status: "active" });
    await setMemory(runners.a, null);
    await setMemory(runners.b, null);
  }
});

test("checksOomRetrySteps retries once after a checks OOM, stops after a second OOM, and resets after an answered question", async () => {
  const { db, runners } = context;
  const setMemory = (runnerId: string, memoryGb: number | null) =>
    db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ memoryTotalBytes: memoryGb === null ? null : memoryGb * 1024 ** 3 })
          .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
      ),
    );
  const { record, running, onA } = await runningOnA();
  await finish(onA, running);
  await setMemory(runners.a, 8);
  await setMemory(runners.b, 32);
  await setWorkItem(db, record.id, { state: "verifying" });
  const runChecks = (largerThan?: string) =>
    context.backend.forItem(record.id)({
      role: "implementer",
      itemId: `display-${record.id}`,
      runId: `checks-command-${record.id}-${largerThan ? "2" : "1"}`,
      prompt: "",
      checksCommand: { rulecheckMode: "shadow" },
      ...(largerThan ? { checksLargerThanRunnerId: largerThan } : {}),
      checkpoint: false,
      mainSha: context.base,
      worktreePath: join(context.root, "workspace"),
      pawsRoot: context.root,
      networkGit: async () => "",
      signal: new AbortController().signal,
    });
  try {
    const first = runChecks();
    const firstCmd = await nextChecks(runners.a);
    await context.submit(firstCmd, runners.a, {
      stopReason: "error",
      failureReason: OUT_OF_MEMORY_REASON,
      errorMessage: "the runner ran out of memory during phase mise",
    });
    expect(await first).toMatchObject({ failureReason: OUT_OF_MEMORY_REASON });
    expect(await db.run((q) => checksOomRetrySteps(q, record.id, context.base))).toMatchObject({
      status: "retry",
      from: runners.a,
      larger: [runners.b],
      exclude: [],
    });

    const second = runChecks(runners.a);
    const secondCmd = await nextChecks(runners.b);
    await context.submit(secondCmd, runners.b, {
      stopReason: "error",
      failureReason: OUT_OF_MEMORY_REASON,
      errorMessage: "the runner ran out of memory during phase verify",
    });
    expect(await second).toMatchObject({ failureReason: OUT_OF_MEMORY_REASON });
    expect(await db.run((q) => checksOomRetrySteps(q, record.id, context.base))).toEqual({
      status: "exhausted",
      errorMessage: "the runner ran out of memory during phase verify",
    });

    const answeredAt = Date.now() + 1_000;
    await db.transaction((q) =>
      q.exec(
        q.orm.insert(q.t.question).values({
          id: `q-retry-${record.id}`,
          itemId: record.id,
          runId: record.runId,
          sessionId: `ses-${record.id}`,
          kind: "closeout-help",
          reason: "blocked_check",
          body: "Retry Closeout?",
          status: "answered",
          answer: "Retry Closeout",
          createdAt: answeredAt - 10,
          answeredAt,
        }),
      ),
    );
    expect(await db.run((q) => checksOomRetrySteps(q, record.id, context.base))).toBeNull();
  } finally {
    await setMemory(runners.a, null);
    await setMemory(runners.b, null);
  }
});

/** Move to another runner on `runnerId`'s card, as the dashboard posts it. */
function moveRequest(runnerId: string, runId: string) {
  return new Request(`https://paws.test/api/runners/${runnerId}/sessions/${runId}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

/** The sessions `runnerId`'s card lists. */
async function card(runnerId: string) {
  return (
    (await listRunnerOverview(context.db, context.workspaceId, context.now)).find(
      (runner) => runner.id === runnerId,
    )?.running ?? []
  );
}

/** A turn running on A, with B paused until it lands there. */
async function runningOnA(notices: string[] = []) {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { running } = context.turn(record, notices);
  const onA = (await context.next(runners.a)) as RunCommand;
  await setRunner(db, runners.b, { status: "active" });
  return { record, running, onA };
}

/** A ends the turn at the base commit, so the next test starts with A free. */
async function finish(onA: RunCommand, running: Promise<unknown>) {
  const base = context.base;
  await context.submit(onA, context.runners.a, { candidateSha: base });
  expect(await running).toMatchObject({ stopReason: "end_turn", candidateSha: base });
}

/** The move route over the fixture's backend; every request here is its route. */
function sessionMoves() {
  const stop = new AbortController();
  const moves = createRunnerSessionMoves({
    store: context.db,
    handOver: (itemId, signal) => context.backend.handOverItem(itemId, signal),
    now: () => context.now,
    signal: stop.signal,
  });
  moveRoutes.add({ stop, settled: moves.settled });
  return {
    settled: moves.settled,
    async fetch(...args: Parameters<typeof moves.fetch>) {
      const response = await moves.fetch(...args);
      if (!response) throw new Error("The move route did not answer.");
      return response;
    },
  };
}

test("an admin moves a session from its runner card, and it continues on the second runner", async () => {
  const { runners } = context;
  const moves = sessionMoves();
  const { record, running, onA } = await runningOnA();
  expect(await card(runners.a)).toMatchObject([{ runId: record.runId, movable: true, move: null }]);

  const response = await moves.fetch(moveRequest(runners.a, record.runId), context.principal);
  expect(response.status).toBe(202);
  expect((await card(runners.a))[0]?.move).toEqual({ status: "moving", reason: null });
  // Asking twice while it moves does not ask the runner again.
  expect((await moves.fetch(moveRequest(runners.a, record.runId), context.principal)).status).toBe(
    202,
  );

  const wip = await context.handOver(onA);
  const onB = (await context.next(runners.b)) as RunCommand;
  await moves.settled();
  expect(onB.runId).toBe(onA.runId);
  expect(onB.repository.baseSha).toBe(wip);
  expect(onB.prompt).toContain("Paws moved this session to another runner");
  // It left A's card and shows on B's, with no move pending.
  expect(await card(runners.a)).toEqual([]);
  expect(await card(runners.b)).toMatchObject([{ runId: record.runId, movable: true, move: null }]);
  expect(await context.next(runners.a, 10)).toBeNull();

  await context.submit(onB, runners.b, { candidateSha: wip });
  expect(await running).toMatchObject({ stopReason: "end_turn", candidateSha: wip });
});

test("with no eligible runner the card row says why, as Linear hears it", async () => {
  const { db, runners } = context;
  const moves = sessionMoves();
  const notices: string[] = [];
  const { record, onA } = await runningOnA(notices);
  await setAgentReady(db, runners.b, 0);
  expect((await moves.fetch(moveRequest(runners.a, record.runId), context.principal)).status).toBe(
    202,
  );
  await context.handOver(onA);
  await moves.settled();
  await until(() => notices.some((n) => n.startsWith("Waiting")));
  expect(notices).toContain(
    "Waiting to move this session from A: Sign in to Claude on another runner. Paws moves it as soon as a runner fits.\n",
  );
  expect(await card(runners.a)).toMatchObject([
    {
      runId: record.runId,
      movable: false,
      move: { status: "waiting", reason: "Sign in to Claude on another runner." },
    },
  ]);
});

test("a member's or inactive admin's move request is refused and the runner is not asked", async () => {
  const { db, runners } = context;
  const moves = sessionMoves();
  const { record, running, onA } = await runningOnA();
  // An inactive admin is refused like a member: only an active admin may move work.
  for (const [name, role, active] of [
    ["member", "member", true],
    ["inactive", "admin", false],
  ] as const) {
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: `${name}-${record.id}`,
      name,
      email: `${name}-${record.id}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: context.workspaceId,
      userId,
      role,
      active,
      teamIds: [],
      now: context.now,
    });
    const response = await moves.fetch(moveRequest(runners.a, record.runId), {
      ...context.principal,
      userId,
      role,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Only workspace admins can move running work.",
    });
  }
  await moves.settled();
  expect(await card(runners.a)).toMatchObject([{ runId: record.runId, movable: true, move: null }]);
  expect(await context.next(runners.a, 50)).toBeNull();
  await finish(onA, running);
});

test("a session that is not running on that runner is not moved", async () => {
  const { runners } = context;
  const moves = sessionMoves();
  const { record, running, onA } = await runningOnA();
  const response = await moves.fetch(moveRequest(runners.b, record.runId), context.principal);
  expect(response.status).toBe(409);
  expect((await card(runners.a))[0]?.move).toBeNull();
  expect(await context.next(runners.a, 50)).toBeNull();
  await finish(onA, running);
});

/** Move running work on `runnerId`'s card, as the dashboard posts it. */
function moveAllRequest(runnerId: string) {
  return new Request(`https://paws.test/api/runners/${runnerId}/sessions/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

/** Two turns running on A, with B paused until both landed there. */
async function twoRunningOnA(notices: string[] = []) {
  const { db, runners } = context;
  const turns = [];
  for (const alongside of [false, true]) {
    const record = await context.item(alongside);
    // Each runner has two slots, so both sessions fit on A and then on B.
    for (const runnerId of Object.values(runners))
      await db.run((q) =>
        q.exec(
          q.orm
            .insert(q.t.runnerCapacity)
            .values({ runnerId, capacity: 2 })
            .onConflictDoUpdate({ target: q.t.runnerCapacity.runnerId, set: { capacity: 2 } }),
        ),
      );
    await setRunner(db, runners.b, { status: "paused" });
    const { running } = context.turn(record, notices);
    turns.push({ record, running, onA: (await context.next(runners.a)) as RunCommand });
  }
  return turns;
}

/** A takes both handover commands, in whichever order Paws sent them, and hands both over. */
async function handOverBoth(turns: { onA: RunCommand }[]) {
  const handovers = [await context.next(context.runners.a), await context.next(context.runners.a)];
  const wips: string[] = [];
  for (const { onA } of turns)
    wips.push(
      await context.handOver(
        onA,
        handovers.find((command) => command && "runId" in command && command.runId === onA.runId),
      ),
    );
  return wips;
}

test("Move running work on a draining runner moves both sessions to the second runner, and A is drained", async () => {
  const { db, runners } = context;
  const moves = sessionMoves();
  const turns = await twoRunningOnA();
  await setRunner(db, runners.a, { status: "draining" });
  await setRunner(db, runners.b, { status: "active" });
  expect(await card(runners.a)).toHaveLength(2);

  const response = await moves.fetch(moveAllRequest(runners.a), context.principal);
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ ok: true, moving: 2 });
  // One move per session, each through the same path as Move to another runner.
  expect((await card(runners.a)).map((session) => session.move)).toEqual([
    { status: "moving", reason: null },
    { status: "moving", reason: null },
  ]);
  // Asking again while they move asks the runner for nothing more.
  expect(await (await moves.fetch(moveAllRequest(runners.a), context.principal)).json()).toEqual({
    ok: true,
    moving: 0,
  });

  const wips = await handOverBoth(turns);
  const landed = [await context.next(runners.b), await context.next(runners.b)] as RunCommand[];
  expect(landed.map((command) => command?.type)).toEqual(["run", "run"]);
  await moves.settled();
  const runIds = turns.map(({ onA }) => onA.runId).sort();
  expect(landed.map((command) => command.runId).sort()).toEqual(runIds);
  // Both left A's card, so it is drained, and B lists both with no move pending.
  expect(await card(runners.a)).toEqual([]);
  expect(
    (await card(runners.b))
      .map(({ runId, movable, move }) => ({ runId, movable, move }))
      .sort((left, right) => left.runId.localeCompare(right.runId)),
  ).toEqual(runIds.map((runId) => ({ runId, movable: true, move: null })));
  const overview = await listRunnerOverview(db, context.workspaceId, context.now);
  expect(overview.find((runner) => runner.id === runners.a)).toMatchObject({
    status: "draining",
    slots: { used: 0 },
    running: [],
  });
  expect(await context.next(runners.a, 10)).toBeNull();

  // B finishes both turns from their WIP commits.
  for (const [index, { onA, running }] of turns.entries()) {
    const onB = landed.find((command) => command.runId === onA.runId)!;
    await context.submit(onB, runners.b, { candidateSha: wips[index]! });
    expect(await running).toMatchObject({ stopReason: "end_turn" });
  }
});

test("with no eligible runner both sessions stay on the draining card with the reason", async () => {
  const { db, runners } = context;
  const moves = sessionMoves();
  const notices: string[] = [];
  const turns = await twoRunningOnA(notices);
  await setRunner(db, runners.a, { status: "draining" });
  await setRunner(db, runners.b, { status: "active" });
  await setAgentReady(db, runners.b, 0);
  expect((await moves.fetch(moveAllRequest(runners.a), context.principal)).status).toBe(202);
  await handOverBoth(turns);
  await moves.settled();
  await until(() => notices.filter((n) => n.startsWith("Waiting")).length === 2);
  // Both stay listed with the reason, so the card counts two waiting instead of Drained.
  expect(
    (await card(runners.a))
      .map(({ runId, movable, move }) => ({ runId, movable, move }))
      .sort((left, right) => left.runId.localeCompare(right.runId)),
  ).toEqual(
    turns
      .map(({ record }) => record.runId)
      .sort()
      .map((runId) => ({
        runId,
        movable: false,
        move: { status: "waiting", reason: "Sign in to Claude on another runner." },
      })),
  );
  expect(await context.next(runners.b, 10)).toBeNull();
});

test("Move running work needs a draining runner and an admin", async () => {
  const { db, runners } = context;
  const moves = sessionMoves();
  const { record, running, onA } = await runningOnA();
  const refused = await moves.fetch(moveAllRequest(runners.a), context.principal);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({
    error: "Drain this runner before moving all of its running work.",
  });
  await setRunner(db, runners.a, { status: "draining" });
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: `inactive-all-${record.id}`,
    name: "inactive",
    email: `inactive-all-${record.id}@example.invalid`,
  });
  await syncWorkspaceMember(db, {
    workspaceId: context.workspaceId,
    userId,
    role: "admin",
    active: false,
    teamIds: [],
    now: context.now,
  });
  const inactive = await moves.fetch(moveAllRequest(runners.a), {
    ...context.principal,
    userId,
    role: "admin",
  });
  expect(inactive.status).toBe(403);
  await moves.settled();
  expect(await card(runners.a)).toMatchObject([{ runId: record.runId, move: null }]);
  expect(await context.next(runners.a, 50)).toBeNull();
  await setRunner(db, runners.a, { status: "active" });
  await finish(onA, running);
});

test("the work turn after start_work waits for a slot on the session's runner, then resumes the same session", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const first = context.turn(record, []);
  const earlier = (await context.next(runners.a)) as RunCommand;
  await context.submit(earlier, runners.a, { candidateSha: context.base });
  expect(await first.running).toMatchObject({ stopReason: "end_turn" });
  // restart() ends the conversation's run; the work turn starts the item's next run.
  await endRun(db, record.runId);
  await setWorkItem(db, record.id, { state: "queued" });
  const next = {
    id: record.id,
    runId: (await beginImplementRun(db, record.id, context.now)).run.id,
  };

  // Another item takes A's only work slot; B stays paused.
  const busy = await context.item(true);
  await setRunner(db, runners.b, { status: "paused" });
  const other = context.turn(busy, []);
  const busyOnA = (await context.next(runners.a)) as RunCommand;
  expect(busyOnA.runId).toBe(busy.runId);

  // With every work slot busy the turn takes none: the resume job waits in line for a slot.
  const waiting = context.turn(next, []);
  expect(String(await waiting.running)).toBe(
    `RunnerCapacityWait: Waiting for a free slot on runner ${runners.a}`,
  );
  expect(await context.next(runners.a, 50)).toBeNull();
  expect(await context.next(runners.b, 50)).toBeNull();

  await context.submit(busyOnA, runners.a, { candidateSha: context.base });
  await other.running;
  await endRun(db, busy.runId);
  const work = context.turn(next, []);
  const onA = (await context.next(runners.a)) as RunCommand;
  expect(onA).toMatchObject({
    type: "run",
    runId: next.runId,
    resumeSessionId: "claude-session",
  });
  expect(onA.checkpoint).not.toBe(false);
  await context.submit(onA, runners.a, { candidateSha: context.base });
  expect(await work.running).toMatchObject({ stopReason: "end_turn" });
});

test("a redelivered tool event is answered once, and a tool without a handler is not available", async () => {
  const { runners, work, results } = context;
  const calls: string[] = [];
  const record = await context.item();
  await setRunner(context.db, runners.b, { status: "paused" });
  const turn = context.turn(
    record,
    [],
    undefined,
    {
      definitions: [{ name: "linear_issue", description: "Read an issue.", inputSchema: {} }],
      call(name, args) {
        calls.push(name);
        if (args.id === "PAS-0") throw new Error("Linear is down");
        if (args.id === "NUL") return Promise.resolve({ text: "\u0000".repeat(16_384) });
        return Promise.resolve({ text: `${String(args.id)}: ${"x".repeat(20_000)}` });
      },
    },
    true,
  );
  const command = (await context.next(runners.a)) as RunCommand;
  expect(command.addRepositories).toBe(true);
  expect(command.tools).toEqual([
    { name: "linear_issue", description: "Read an issue.", inputSchema: {} },
  ]);
  const event = { type: "tool" as const, name: "linear_issue", arguments: { id: "PAS-1" } };
  await context.events(command, runners.a, [event]);
  await until(() => results.answered(command.runId, command.generation, 1));
  const token = await context.grant(command, runners.a);
  await work
    .event({
      runnerId: runners.a,
      runId: command.runId,
      generation: command.generation,
      sequence: 1,
      token,
      event,
    })
    .catch(() => undefined);
  await context.events(command, runners.a, [
    { type: "tool", name: "linear_issue", arguments: { id: "PAS-0" } },
  ]);
  await until(() => results.answered(command.runId, command.generation, 2));
  const first = JSON.parse((await results.answered(command.runId, command.generation, 1))!);
  expect(first.text.startsWith("PAS-1: ")).toBe(true);
  expect(Buffer.byteLength(first.text)).toBe(16_384);
  expect(JSON.parse((await results.answered(command.runId, command.generation, 2))!)).toEqual({
    text: "That tool is not available.",
    isError: true,
  });
  await context.events(command, runners.a, [
    { type: "tool", name: "linear_issue", arguments: { id: "NUL" } },
  ]);
  const escaped = (await until(() => results.answered(command.runId, command.generation, 3)))!;
  expect(escaped.length).toBeLessThanOrEqual(65_536);
  expect(new Set(JSON.parse(escaped).text)).toEqual(new Set(["\u0000"]));
  expect(calls).toEqual(["linear_issue", "linear_issue", "linear_issue"]);
  await context.submit(command, runners.a, { candidateSha: context.base });
  expect(await turn.running).toMatchObject({ stopReason: "end_turn" });
});

test("a tool event on a run without a handler is answered as not available", async () => {
  const { runners, results } = context;
  const event = { type: "tool" as const, name: "linear_issue", arguments: { id: "PAS-1" } };
  const bare = await context.item();
  await setRunner(context.db, runners.b, { status: "paused" });
  const plain = context.turn(bare, []);
  const onA = (await context.next(runners.a)) as RunCommand;
  expect(onA.tools).toBeUndefined();
  expect(onA.addRepositories).toBeUndefined();
  await context.events(onA, runners.a, [event]);
  await until(() => results.answered(onA.runId, onA.generation, 1));
  expect(JSON.parse((await results.answered(onA.runId, onA.generation, 1))!)).toEqual({
    text: "That tool is not available.",
    isError: true,
  });
  await context.submit(onA, runners.a, { candidateSha: context.base });
  expect(await plain.running).toMatchObject({ stopReason: "end_turn" });
});

test.each(["version", "run"])("a stale question %s keeps item running", async (comparison) => {
  const { db, runners, results } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { id: itemId, runId, sessionKey: sessionId } = record;
  const { version } = (await getWorkItem(db, itemId))!;
  const owner = { itemId, runId, sessionId, version };
  let before!: Awaited<ReturnType<typeof getWorkItem>>;
  const turn = context.turn(record, [], async (request) => {
    const change =
      comparison === "version"
        ? { version: version + 1 }
        : { currentRunId: (await insertRun(db, { itemId, now: context.now })).id };
    await setWorkItem(db, itemId, change);
    before = await getWorkItem(db, itemId);
    await db.transaction((q) => askSteps(q, owner, "agent", request.question));
    return { answer: "Question posted" };
  });
  const command = (await context.next(runners.a, 1000)) as RunCommand;
  await context.events(command, runners.a, [{ type: "question", text: "Which?", options: [] }]);
  if (comparison !== "version") {
    expect(await context.next(runners.a)).toMatchObject({ type: "cancel", runId: record.runId });
    await turn.running;
    expect((await getRun(db, runId))?.status).toBe("lost");
  } else {
    const answer = await until(() => results.answered(runId, command.generation, 1));
    expect(answer).toBe("Question not delivered. Ask again.");
  }
  expect(await getWorkItem(db, itemId)).toEqual({ ...before!, state: "running" });
  expect(await openedQuestion(db, record.runId)).toBeUndefined();
  if (comparison === "version") {
    await context.submit(command, runners.a, { candidateSha: context.base });
    expect(await turn.running).toMatchObject({ stopReason: "end_turn" });
  }
});

test("replayed questions attach to the open answer without asking or cancelling again", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(context.db, runners.b, { status: "paused" });
  let asks = 0;
  const ask = async (request: { question: string }, signal: AbortSignal) => {
    asks++;
    await insertQuestion(db, {
      itemId: record.id,
      runId: record.runId,
      sessionId: record.id,
      body: request.question,
      status: "open",
    });
    for (;;) {
      const row = await openedQuestion(db, record.runId);
      if (row?.answer) return { answer: row.answer };
      await delay(1, undefined, { signal });
    }
  };
  const first = context.turn(record, [], ask);
  const command = (await context.next(runners.a)) as RunCommand;
  const event = { type: "question" as const, text: "Which delimiter?", options: [] };
  await context.events(command, runners.a, [event]);
  await until(() => asks > 0);
  // Replay while the first ask is still waiting on its answer.
  await context.events(command, runners.a, [event, event]);
  expect(await context.next(runners.a, 50)).toBeNull();
  expect(asks).toBe(1);
  await answerQuestion(db, record.runId, "Use commas.");
  await until(() => context.results.answered(command.runId, command.generation, 3));
  expect(await context.results.answered(command.runId, command.generation, 1)).toBe("Use commas.");
  expect(await questionAnswers(db, record.runId)).toHaveLength(3);
  expect(
    (await context.answers(command)).map(({ sequence, answer }) => ({ sequence, answer })),
  ).toEqual([1, 2, 3].map((sequence) => ({ sequence, answer: "Use commas." })));
  expect(await context.answers(command, 3)).toEqual([]);
  // A later answered request must not be held behind an unanswered duplicate.
  await context.events(command, runners.a, [
    { type: "question", text: "Which encoding?", options: [] },
  ]);
  await context.results.answer({
    runId: command.runId,
    generation: command.generation,
    sequence: 4,
    answer: "UTF-8",
  });
  expect(await context.answers(command, 3)).toEqual([{ sequence: 4, answer: "UTF-8" }]);
  expect(await context.next(runners.a, 50)).toBeNull();
  expect(asks).toBe(1);
  await context.submit(command, runners.a, { candidateSha: context.base });
  expect(await first.running).toMatchObject({ stopReason: "end_turn" });
});

test("different text while a question is open still fails as overlapping questions", async () => {
  const { runners } = context;
  const record = await context.item();
  await setRunner(context.db, runners.b, { status: "paused" });
  let release!: (answer: { answer: string }) => void;
  const turn = context.turn(
    record,
    [],
    async (_, signal) =>
      new Promise((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const command = (await context.next(runners.a)) as RunCommand;
  await context.events(command, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
    { type: "question", text: "Which encoding?", options: [] },
  ]);
  expect(await context.next(runners.a)).toMatchObject({ type: "cancel" });
  release({ answer: "Unused after cancellation" });
  expect(String(await turn.running)).toContain("overlapping questions");
});

test("a replay attaches to a question already stored by an earlier attachment", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(context.db, runners.b, { status: "paused" });
  await insertQuestion(db, {
    itemId: record.id,
    runId: record.runId,
    sessionId: record.sessionKey,
    body: "Which delimiter?",
    status: "open",
  });
  // Opening the question bumped the item version; that alone must not make the replay stale.
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ version: sql`${q.t.workItem.version} + 1` })
        .where(eq(q.t.workItem.id, record.id)),
    ),
  );
  let asks = 0;
  const turn = context.turn(record, [], async () => {
    asks++;
    throw new Error("Question owner is stale");
  });
  const command = (await context.next(runners.a)) as RunCommand;
  await context.events(command, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
  ]);
  expect(await context.next(runners.a, 50)).toBeNull();
  expect(asks).toBe(0);
  // The first sequence was consumed before Paws restarted; the runner replays at sequence 2.
  turn.stop.abort(new PawsShutdown());
  await turn.running;
  const resumed = context.turn(record, [], "stale");
  await context.events(command, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
  ]);
  expect(await context.next(runners.a, 50)).toBeNull();
  await answerQuestion(db, record.runId, "Use commas.");
  await until(() => context.results.answered(command.runId, command.generation, 2));
  expect(await context.results.answered(command.runId, command.generation, 1)).toBe("Use commas.");
  expect(await questionAnswers(db, record.runId)).toHaveLength(2);
  expect(await context.next(runners.a, 50)).toBeNull();
  await context.submit(command, runners.a, { candidateSha: context.base });
  expect(
    (await context.answers(command)).map(({ sequence, answer }) => ({ sequence, answer })),
  ).toEqual([1, 2].map((sequence) => ({ sequence, answer: "Use commas." })));
  expect(await context.answers(command, 2)).toEqual([]);
  expect(await resumed.running).toMatchObject({ stopReason: "end_turn" });
});

for (const [owner, change] of [
  ["is cancelled", { cancelRequested: 1 }],
  ["has no current run", { currentRunId: null }],
] as const) {
  test(`a replay gets no answer when the item ${owner}, before or after attaching`, async () => {
    for (const whileAttached of [false, true]) {
      const { db, runners } = context;
      const record = await context.item();
      await setRunner(db, runners.b, { status: "paused" });
      await insertQuestion(db, {
        itemId: record.id,
        runId: record.runId,
        sessionId: record.sessionKey,
        body: "Which delimiter?",
        status: "open",
      });
      let asks = 0;
      const turn = context.turn(record, [], async () => {
        asks++;
        return { answer: "Never asked." };
      });
      const command = (await context.next(runners.a)) as RunCommand;
      const stale = () => setWorkItem(db, record.id, change);
      await context.events(command, runners.a, [
        { type: "question", text: "Which delimiter?", options: [] },
      ]);
      if (whileAttached) expect(await context.next(runners.a, 50)).toBeNull();
      await setRunner(db, runners.a, { lastSeenAt: 0 });
      await stale();
      await answerQuestion(db, record.runId, "Too late.");
      expect(await context.next(runners.a)).toMatchObject({ type: "cancel" });
      // The run's lease checks may refuse this turn before the question owner check does.
      expect(await turn.running).toBeInstanceOf(Error);
      expect(asks).toBe(0);
      expect(await questionAnswers(db, record.runId)).toEqual([]);
    }
  });
}

test("a replay fails as stale when the open question belongs to an earlier session", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  await insertQuestion(db, {
    itemId: record.id,
    runId: record.runId,
    sessionId: "earlier-session",
    body: "Which delimiter?",
    status: "open",
  });
  let asks = 0;
  const turn = context.turn(record, [], async () => {
    asks++;
    return { answer: "Never asked." };
  });
  const command = (await context.next(runners.a)) as RunCommand;
  await setRunner(db, runners.a, { lastSeenAt: 0 });
  await context.events(command, runners.a, [
    { type: "question", text: "Which delimiter?", options: [] },
  ]);
  expect(await context.next(runners.a)).toMatchObject({ type: "cancel" });
  expect(await turn.running).toMatchObject({ message: "Question owner is stale" });
  expect((await getWorkItem(db, record.id))?.state).toBe("running");
  expect(asks).toBe(0);
  expect(await questionAnswers(db, record.runId)).toEqual([]);
});

function startReview(record: { id: string }, attempt: number) {
  const stop = new AbortController();
  const running = context.backend
    .forItem(record.id)({
      profile: { agent: "claude", model: "reviewer-model" },
      role: "reviewer",
      readOnly: true,
      itemId: `display-${record.id}`,
      runId: `rev-${record.id}-${attempt}`,
      prompt: "Review fixture",
      worktreePath: join(context.root, "workspace"),
      pawsRoot: context.root,
      signal: stop.signal,
    })
    .catch((error: unknown) => error);
  return { stop, running };
}

async function liveBinding(runnerId: string) {
  const binding = (await listAgentBindings(context.db, context.workspaceId)).find(
    (row) => row.runnerId === runnerId && row.removedAt === null,
  )!;
  context.accountBindings.add(binding.id);
  return { accountId: binding.accountId, bindingId: binding.id };
}

async function nextReview(runnerId: string) {
  for (let index = 0; index < 50; index++) {
    const command = await context.next(runnerId, 20);
    if (command?.type === "review") return command;
  }
  return undefined;
}

function toolchainQuestionResult(command: RunCommand, candidateSha: string) {
  return {
    executionId: workspaceId(),
    commandId: command.id,
    account: command.account,
    role: "implementer" as const,
    stopReason: "end_turn" as const,
    cancelled: false,
    timedOut: false,
    authRequired: false,
    agentExited: false,
    candidateSha,
  };
}

test("a turn that ended on a missing-toolchain question is accepted once and frees its slot", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const { running } = context.turn(record, [], async (request) => {
    await insertQuestion(db, {
      itemId: record.id,
      runId: record.runId,
      sessionId: record.sessionKey,
      body: request.question,
      status: "open",
    });
    return { answer: "Question posted to the team. End your turn now." };
  });
  const onA = (await context.next(runners.a)) as RunCommand;
  await context.events(onA, runners.a, [
    { type: "question", text: "Cargo.toml needs cargo.", options: [] },
  ]);
  await until(async () => (await questionAnswers(db, onA.runId)).length > 0);
  await setWorkItem(db, record.id, { state: "awaiting_input" });
  const access = {
    runnerId: runners.a,
    runId: onA.runId,
    generation: onA.generation,
    token: await context.grant(onA, runners.a),
  };
  const result = toolchainQuestionResult(onA, context.base);
  expect(await context.results.submit({ ...access, result })).toEqual({ duplicate: false });
  expect(await context.results.submit({ ...access, result })).toEqual({ duplicate: true });
  expect(await running).toMatchObject({ stopReason: "end_turn", agentExited: false });
  const work = await db.run((q) =>
    q.one(
      q.orm
        .select({ endedAt: q.t.runnerWork.endedAt })
        .from(q.t.runnerWork)
        .where(eq(q.t.runnerWork.runId, onA.runId)),
    ),
  );
  expect(work?.endedAt).not.toBeNull();
  expect((await getWorkItem(db, record.id))?.state).toBe("awaiting_input");
  expect(await openedQuestion(db, onA.runId)).toBeTruthy();
});

test("a candidate without the agent is refused when the turn did not end on a question", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  context.turn(record, []);
  const onA = (await context.next(runners.a)) as RunCommand;
  const access = {
    runnerId: runners.a,
    runId: onA.runId,
    generation: onA.generation,
    token: await context.grant(onA, runners.a),
  };
  const result = toolchainQuestionResult(onA, context.base);
  await expect(context.results.submit({ ...access, result })).rejects.toThrow(
    "Runner result command binding is invalid.",
  );
  await expect(
    context.results.submit({ ...access, result: { ...result, sessionId: "claude-session" } }),
  ).rejects.toThrow("Runner result command binding is invalid.");
});

test("a review after the session's account was removed starts fresh on the remaining account", async () => {
  const { db, runners } = context;
  const record = await context.item();
  await setRunner(db, runners.b, { status: "paused" });
  const implementing = context.turn(record, []);
  const onA = (await context.next(runners.a)) as RunCommand;
  await context.submit(onA, runners.a, { candidateSha: context.base });
  await implementing.running;
  await setRunner(db, runners.b, { status: "active" });
  const removed = await liveBinding(runners.a);
  await removeAgentAccount(db, {
    workspaceId: context.workspaceId,
    accountId: removed.accountId,
    now: context.now,
  });
  await bindFixtureAccounts(db, runners.b, "claude");
  const remaining = await liveBinding(runners.b);
  await context.work.heartbeat(runners.b);
  const { stop, running } = startReview(record, 1);
  const onB = await nextReview(runners.b);
  stop.abort();
  await running;
  expect(onB).toBeDefined();
  expect(onB?.account?.bindingId).toBe(remaining.bindingId);
  expect(onB).not.toHaveProperty("resumeSessionId");
  expect(onB).not.toHaveProperty("restoreSession");
});

test("a review that reports Not logged in marks its binding auth-required and moves to the other runner", async () => {
  const { db, runners } = context;
  const record = await context.item();
  const signedOut = await liveBinding(runners.a);
  await liveBinding(runners.b);
  await setRunner(db, runners.b, { status: "paused" });
  const { stop, running } = startReview(record, 1);
  const onA = await nextReview(runners.a);
  expect(onA).toBeDefined();
  await setRunner(db, runners.b, { status: "active" });
  await context.results.submit({
    runnerId: runners.a,
    runId: onA!.runId,
    generation: onA!.generation,
    token: (
      await context.work.issueGrant({
        runnerId: runners.a,
        runId: onA!.runId,
        commandId: onA!.id,
        generation: onA!.generation,
      })
    ).token,
    result: {
      executionId: workspaceId(),
      commandId: onA!.id,
      account: onA!.account,
      role: "reviewer",
      stopReason: "error",
      errorMessage:
        "/opt/paws-runner/bin/claude -p --resume exited 1: Not logged in · Please run /login",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
    },
  });
  const onB = await nextReview(runners.b);
  stop.abort();
  await running;
  expect(onB).toBeDefined();
  expect(onB?.account?.bindingId).not.toBe(signedOut.bindingId);
  const health = await db.run((q) => bindingAccountHealthSteps(q, signedOut.bindingId));
  expect(health.map((row) => row.state)).toContain("auth_required");
  await removeAgentAccount(db, {
    workspaceId: context.workspaceId,
    accountId: signedOut.accountId,
    now: context.now,
  });
});
