import { waitFor } from "./wait-for";
import { boundResultSubmissions } from "./bound-runner-account";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { NO_HOST_READ_PROMPT } from "../src/acp";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, spyOn, test } from "bun:test";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { git, type AcpEvent, type RunAgentOptions } from "../src/acp";
import { PawsShutdown, RunnerCapacityWait } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  enqueueJob,
  getRun,
  getWorkItem,
  insertQueuedItem,
  insertRunnerResultSteps,
  listJobs,
  listRunnerOverview,
  markRunSteps,
  prepareShutdown,
  PUBLISH_BUNDLE_JOB,
  putWorkspaceUser,
  recordLinearInstallation,
  recoverOnStartup,
  runnerHasCapacitySteps,
  runnerOccupancySteps,
  runnerSlotsHeldBetweenCommandsSteps,
  saveCheckpoint,
  wakeRunWatches,
} from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerArtifactStore } from "../src/runner-artifacts";
import { stageToolCommand, stageToolResult } from "../src/loop/stage-tool";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import {
  RUNNER_LEASE_GRACE_MS,
  type RunnerCommand,
  type RunnerResult,
} from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import {
  createFakeRunnerTranscriptObjects,
  createRunnerTranscripts,
} from "../src/runner-transcripts";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seedCandidate } from "./helpers";
import { createFakeRunnerAuthority, fakeRunnerCsr } from "./runner-authority-fixture";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { offerFixtureModels, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const HOSTED = {
  owner: "acme",
  repo: "fixture",
  remoteUrl: "https://github.com/acme/fixture.git",
};
const FOLDER = {
  owner: "local:01MAS1AN6PFM13C1SRYKEESW02",
  repo: "",
  remoteUrl: "",
};
const REVIEW_TEXT = "[]";
const REPORT = "Closeout report for the checks";

type CloseoutCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" }>;

let repoTemplate: Promise<{ dir: string; base: string; head: string }> | null = null;

function getRepoTemplate() {
  repoTemplate ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "paws-closeout-restart-tpl-"));
    const worktree = join(dir, "worktree");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    await git(["init", "-b", "main", worktree]);
    writeFileSync(join(worktree, "app.txt"), "one\n");
    await git(["-C", worktree, "add", "."]);
    await git(["-C", worktree, "commit", "-m", "base"], { env });
    const base = (await git(["-C", worktree, "rev-parse", "HEAD"])).trim();
    writeFileSync(join(worktree, "app.txt"), "two\n");
    await git(["-C", worktree, "commit", "-am", "head"], { env });
    const head = (await git(["-C", worktree, "rev-parse", "HEAD"])).trim();
    seedCandidate(dir, "item", worktree, { owner: "acme", repo: "fixture" });
    return { dir, base, head };
  })();
  return repoTemplate;
}

afterAll(async () => {
  if (!repoTemplate) return;
  const { dir } = await repoTemplate;
  rmSync(dir, { recursive: true, force: true });
});

async function fixture(
  agentRead = false,
  withTranscripts = false,
  capacity = 1,
  repository = HOSTED,
) {
  const root = mkdtempSync(join(tmpdir(), "paws-closeout-restart-"));
  const { dir: tplDir, base, head } = await getRepoTemplate();
  cpSync(tplDir, root, { recursive: true });
  const worktree = join(root, "worktree");

  const store = await tempStore();
  const { db } = store;
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values([
      { workspaceId: workspace.id, repository: "acme/fixture", teamId: "team" },
      { workspaceId: workspace.id, repository: FOLDER.owner, teamId: "team" },
    ]),
  );
  const control = createRunnerControl({
    store: db,
    authority: createFakeRunnerAuthority(),
    disconnect() {},
  });
  const enrollment = { name: "fixture", csr: fakeRunnerCsr("client") };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (
      await control.createEnrollment(
        { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now, teamIds: [] },
        enrollment,
      )
    ).token,
  });
  await seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "claude" }),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId, runnerVersion: "9.0.0", reportedAt: now }),
  );
  await offerFixtureModels(db, runnerId, "claude", ["review-model"]);
  async function addItem(id: string) {
    if (id !== "item" || repository !== HOSTED) seedCandidate(root, id, worktree, repository);
    const item = await insertQueuedItem(db, {
      id,
      now,
      sessionKey: id === "item" ? "session" : id,
    });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: item.sessionKey!,
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, item.sessionKey!, item.delegationId, { actorId: "owner" });
    await bindWorkItemRepository(db, item.id, repository);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, item.id)),
    );
    await applyWorkItemEvent(db, item.id, "turn_ended");
    await saveCheckpoint(db, item.id, {
      phase: "verifying",
      baseSha: base,
      wipCommit: head,
    });
    return { item, run };
  }
  const { item, run } = await addItem("item");

  const keys = generateKeyPairSync("ed25519");
  await boundPlacementAccounts(db);
  async function open() {
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
    });
    boundHeartbeat(db, work);
    const results = createRunnerResults({ store: db, work });
    const health = createRunnerHealth({ store: db, work });
    boundResultSubmissions(db, results, health);
    const artifacts = createRunnerArtifactStore({ root: join(root, "stage-artifacts"), work });
    const backend = createRemoteAgentRunner({
      artifacts,
      store: db,
      instanceId: await runnerFixtureInstance(db),
      work,
      results,
      health,
      placement: createRunnerPlacement({ store: db }),
      pollIntervalMs: 5,
      agentRead,
      ...(withTranscripts && {
        transcripts: createRunnerTranscripts({
          store: db,
          work,
          objects: createFakeRunnerTranscriptObjects(),
          key: Buffer.alloc(32, 7),
        }),
      }),
      async fetchCandidate() {},
    });
    return { work, results, backend, artifacts };
  }
  let services = await open();

  const placed: CloseoutCommand[] = [];
  const sim = { stopped: false, paused: false, busy: false };
  const handled = new Set<string>();
  const runner = (async () => {
    while (!sim.stopped) {
      if (!sim.paused) {
        sim.busy = true;
        const { work } = services;
        await work.heartbeat(runnerId, capacity);
        for (const envelope of await work.commands(runnerId)) {
          const command = JSON.parse(
            Buffer.from(envelope.payload, "base64url").toString(),
          ) as RunnerCommand;
          if (handled.has(command.id)) continue;
          handled.add(command.id);
          await work.acknowledge(runnerId, command.id);
          if (command.type === "cancel")
            await work.heartbeat(
              runnerId,
              capacity,
              {},
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              [{ runId: command.runId, generation: command.generation, commandId: command.id }],
            );
          if (command.type === "run" || command.type === "checks" || command.type === "review")
            placed.push(command);
        }
        sim.busy = false;
      }
      await Bun.sleep(5);
    }
  })();

  const events: AcpEvent[] = [];
  const common = (signal: AbortSignal) => ({
    itemId: item.id,
    worktreePath: worktree,
    pawsRoot: root,
    checkpoint: false as const,
    signal,
    onEvent(event: AcpEvent) {
      events.push(event);
    },
  });
  const review = (signal: AbortSignal): RunAgentOptions => ({
    ...common(signal),
    role: "reviewer",
    runId: "rev-item-1",
    profile: { agent: "claude", model: "review-model" },
    prompt: `Review ${base}..${head} with the agent's review command.`,
    readOnly: true,
    mainSha: base,
    reviewCommand: { base },
  });
  const checks = (signal: AbortSignal, commit = head): RunAgentOptions => ({
    ...common(signal),
    role: "implementer",
    runId: `checks-item-${commit.slice(0, 7)}-1`,
    profile: { agent: "claude", model: null },
    prompt: `Run the Closeout checks at ${commit}.`,
    mainSha: base,
    networkGit: async (args) => {
      const target = args.at(-1)!;
      if (args.includes("fetch")) {
        const ref = target.slice(target.indexOf(":") + 1);
        return git(["--git-dir", args[1]!, "update-ref", ref, head]);
      }
      return "";
    },
  });
  const until = async (ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 2_000; i++) {
      if (await ready()) return;
      await Bun.sleep(5);
    }
    throw new Error("Timed out");
  };
  const commandCount = async (kind?: string) => {
    const [row] = await db.run((q) =>
      q.all(
        q.orm
          .select({ n: count() })
          .from(q.t.runnerCommand)
          .where(kind === undefined ? undefined : eq(q.t.runnerCommand.kind, kind)),
      ),
    );
    return Number(row!.n);
  };
  const consumed = async () => {
    const [row] = await db.run((q) =>
      q.all(
        q.orm
          .select({ sequence: q.t.runnerWork.consumedSequence })
          .from(q.t.runnerWork)
          .where(eq(q.t.runnerWork.runId, run.id)),
      ),
    );
    return row?.sequence ?? 0;
  };
  const grant = async (command: CloseoutCommand) =>
    (
      await services.work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      })
    ).token;

  return {
    base,
    head,
    runnerId,
    workspaceId: workspace.id,
    async dedicateRunner() {
      await seed(
        db,
        (q) =>
          q.orm
            .update(q.t.runner)
            .set({ isolation: "issue_vm" })
            .where(eq(q.t.runner.id, runnerId)),
        (q) =>
          q.orm.insert(q.t.issueVm).values({
            id: "fixture-vm",
            workspaceId: workspace.id,
            itemId: item.id,
            memberUserId: userId,
            provider: "fixture",
            runnerId,
            state: "awake",
            createdAt: now,
            stateAt: now,
          }),
      );
    },
    addItem,
    grant,
    root,
    item,
    run,
    placed,
    events,
    review,
    checks,
    until,
    commandCount,
    consumed,
    cancelAcknowledged: async () =>
      (
        await db.run((q) =>
          q.all(
            q.orm
              .select({ id: q.t.runnerCommand.id })
              .from(q.t.runnerCommand)
              .where(
                and(
                  eq(q.t.runnerCommand.kind, "cancel"),
                  isNotNull(q.t.runnerCommand.acknowledgedAt),
                ),
              ),
          ),
        )
      ).length > 0,
    get db() {
      return db;
    },
    get services() {
      return services;
    },
    async say(command: CloseoutCommand, sequence: number, text: string) {
      await services.work.event({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: await grant(command),
        sequence,
        event: {
          type: "activity",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });
    },
    async finish(command: CloseoutCommand, result: Partial<RunnerResult>) {
      return services.results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: await grant(command),
        result: {
          executionId: workspaceId(),
          commandId: command.id,
          role: command.type === "review" ? "reviewer" : "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          identity: { session: `session-${command.id}`, model: "fixture", provider: "fixture" },
          ...result,
        },
      });
    },
    async expireRunnerLease() {
      sim.paused = true;
      await waitFor(() => !sim.busy);
      const lease = await db.run((q) =>
        q.one(
          q.orm
            .select({ until: q.t.runnerWork.leaseUntil })
            .from(q.t.runnerWork)
            .where(eq(q.t.runnerWork.runId, run.id)),
        ),
      );
      return lease!.until + RUNNER_LEASE_GRACE_MS + 1_000;
    },
    async restart() {
      sim.paused = true;
      while (sim.busy) await Bun.sleep(1);
      services = await open();
      sim.paused = false;
    },
    async close() {
      sim.stopped = true;
      await runner;
      await store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function shutDownMidCommand(
  f: Fixture,
  options: (signal: AbortSignal) => RunAgentOptions,
  check = false,
) {
  const shutdown = new AbortController();
  const first = f.services.backend
    .forItem(f.item.id)(options(shutdown.signal))
    .then(
      () => null,
      (error: unknown) => error,
    );
  await f.until(() => f.placed.length === 1);
  const command = f.placed[0]!;
  if (check)
    await f.services.work.event({
      runnerId: f.runnerId,
      runId: command.runId,
      generation: command.generation,
      token: await f.grant(command),
      sequence: 1,
      event: {
        type: "closeout",
        progress: {
          type: "started",
          head: f.head,
          id: "long-test",
          kind: "command",
          command: "test",
          attempt: 1,
          maxAttempts: 3,
        },
      },
    });
  else await f.say(command, 1, "Before the restart.");
  await f.until(async () => (await f.consumed()) === 1);
  shutdown.abort(new PawsShutdown());
  expect(await first).not.toBeNull();
  return command;
}

async function restartWithRunnerHolding(f: Fixture) {
  expect(await f.commandCount("cancel")).toBe(0);
  await prepareShutdown(f.db);
  expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
    state: "verifying",
    recoveryAttempts: 0,
  });
  expect((await getRun(f.db, f.run.id))?.status).toBe("active");
  await f.restart();
  expect(await recoverOnStartup(f.db)).toEqual([{ type: "reverify" }]);
  expect(await recoverOnStartup(f.db)).toEqual([{ type: "reverify" }]);
  expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
    state: "verifying",
    recoveryAttempts: 0,
  });
  expect(
    (await listJobs(f.db)).filter(
      (job) => job.queue === "run.reverify" && job.status === "pending",
    ),
  ).toHaveLength(1);
}

const messages = (events: AcpEvent[], text: string) =>
  events.filter(
    (event) =>
      event.type === "session_update" &&
      event.update.sessionUpdate === "agent_message_chunk" &&
      event.update.content.type === "text" &&
      event.update.content.text === text,
  );

const results = async (f: Fixture) =>
  (
    await f.db.run((q) =>
      q.all(
        q.orm
          .select({ runId: q.t.runnerResult.runId })
          .from(q.t.runnerResult)
          .where(eq(q.t.runnerResult.runId, f.run.id)),
      ),
    )
  ).length;

const workRow = async (f: Fixture) =>
  f.db.run((q) =>
    q.one(q.orm.select().from(q.t.runnerWork).where(eq(q.t.runnerWork.runId, f.run.id))),
  );

const ended = async (f: Fixture) => {
  const [row] = await f.db.run((q) =>
    q.all(
      q.orm
        .select({ endedAt: q.t.runnerWork.endedAt })
        .from(q.t.runnerWork)
        .where(eq(q.t.runnerWork.runId, f.run.id)),
    ),
  );
  return row?.endedAt ?? null;
};

test("a Closeout review keeps running through a Paws restart and its result is used once", async () => {
  const f = await fixture();
  try {
    const command = await shutDownMidCommand(f, f.review);
    expect(command.type).toBe("review");
    await restartWithRunnerHolding(f);

    expect(await f.finish(command, { reviewText: REVIEW_TEXT })).toEqual({ duplicate: false });
    const commands = await f.commandCount();
    f.events.length = 0;
    const result = await f.services.backend.forItem(f.item.id)(
      f.review(new AbortController().signal),
    );

    expect(result).toMatchObject({ stopReason: "end_turn", agentExited: true, cancelled: false });
    expect(f.placed).toHaveLength(1);
    expect(await f.commandCount()).toBe(commands);
    expect(messages(f.events, REVIEW_TEXT)).toHaveLength(1);
    expect(f.events.filter((event) => event.type === "prompt_complete")).toHaveLength(1);
    expect(await results(f)).toBe(1);
    expect(await ended(f)).not.toBeNull();
  } finally {
    await f.close();
  }
}, 60_000);

test("a Closeout check run keeps running through a Paws restart and its report is used once", async () => {
  const f = await fixture();
  try {
    const command = await shutDownMidCommand(f, f.checks, true);
    expect(command.type).toBe("run");
    await restartWithRunnerHolding(f);

    const commands = await f.commandCount();
    f.events.length = 0;
    const restored: string[] = [];
    const resumed = f.services.backend.forItem(f.item.id)({
      ...f.checks(new AbortController().signal),
      closeoutProgress: {
        record: async (event) => {
          if (event.type === "started") restored.push(event.id);
        },
      },
    });
    await f.until(() => restored.length === 1);
    expect(restored).toEqual(["long-test"]);
    expect(await f.consumed()).toBe(1);
    expect(await f.finish(command, { candidateSha: f.head, closeoutReport: REPORT })).toEqual({
      duplicate: false,
    });
    const result = await resumed;

    expect(result).toMatchObject({ stopReason: "end_turn", closeoutReport: REPORT });
    expect(f.placed).toHaveLength(1);
    expect(await f.commandCount()).toBe(commands);
    expect(f.events.filter((event) => event.type === "prompt_complete")).toHaveLength(1);
    expect(await results(f)).toBe(1);
    expect(await ended(f)).not.toBeNull();
  } finally {
    await f.close();
  }
}, 60_000);

test("a takeover of expired work with a pending publication replays Closeout progress once and sends no cancel", async () => {
  const f = await fixture();
  try {
    const command = await shutDownMidCommand(f, f.checks, true);
    await f.expireRunnerLease();
    const at = Date.now();
    await seed(
      f.db,
      (q) =>
        q.orm
          .update(q.t.runnerWork)
          .set({ leaseUntil: at - RUNNER_LEASE_GRACE_MS - 1 })
          .where(eq(q.t.runnerWork.runId, f.run.id)),
      (q) =>
        q.orm.insert(q.t.runBundle).values({
          ...{ id: "bundle", workspaceId: f.workspaceId, repository: "acme/fixture" },
          ...{ runId: f.run.id, itemId: f.item.id, commandId: command.id, generation: 1 },
          ...{ kind: "candidate", sequence: 0, status: "ready", reservedAt: at },
          ...{ createdAt: at, readyAt: at, outcome: { stopReason: "end_turn" } },
        }),
    );
    const jobKey = `${PUBLISH_BUNDLE_JOB}:${f.run.id}:1`;
    await enqueueJob(f.db, { queue: PUBLISH_BUNDLE_JOB, jobKey, payload: {} });
    const restored: string[] = [];
    const resumed = f.services.backend.forItem(f.item.id)({
      ...f.checks(new AbortController().signal),
      closeoutProgress: {
        record: async (event) => {
          if (event.type === "started") restored.push(event.id);
        },
      },
    });
    await waitFor(async () => (await workRow(f))?.lostAt != null);
    expect(restored).toEqual([]);
    const result: RunnerResult = {
      executionId: workspaceId(),
      commandId: command.id,
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      candidateSha: f.head,
      closeoutReport: REPORT,
    };
    const row = { runId: f.run.id, generation: 1, commandId: command.id, receivedAt: at };
    await f.db.transaction((q) =>
      insertRunnerResultSteps(q, { ...row, payload: JSON.stringify(result) }),
    );
    wakeRunWatches(f.db, f.run.id);
    expect(await resumed).toMatchObject({ stopReason: "end_turn", closeoutReport: REPORT });
    expect(restored).toEqual(["long-test"]);
    expect(f.placed).toHaveLength(1);
    expect(await f.commandCount("cancel")).toBe(0);
    expect(await results(f)).toBe(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("a delivered Closeout result has only one backend importer", async () => {
  const f = await fixture();
  try {
    const command = await shutDownMidCommand(f, f.review);
    await restartWithRunnerHolding(f);
    await f.finish(command, { reviewText: REVIEW_TEXT });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const input = f.review(new AbortController().signal);
    input.onEvent = async () => {
      entered = true;
      await held;
    };
    const reader = f.services.backend.forItem(f.item.id)(input);
    try {
      await f.until(() => entered);
      expect(f.services.backend.runInProgress(f.run.id)).toBe(true);
      await expect(
        f.services.backend.forItem(f.item.id)(f.review(new AbortController().signal)),
      ).rejects.toBeInstanceOf(RunnerCapacityWait);
    } finally {
      release();
      await reader;
    }
    expect(f.services.backend.runInProgress(f.run.id)).toBe(false);
    expect(await ended(f)).not.toBeNull();
    expect(f.placed).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("a kept Closeout command for another head is cancelled and the checks are placed again", async () => {
  const f = await fixture();
  try {
    const stale = await shutDownMidCommand(f, (signal) => f.checks(signal, "b".repeat(40)));
    await restartWithRunnerHolding(f);

    const attempt = () =>
      f.services.backend.forItem(f.item.id)(f.checks(new AbortController().signal));
    const resumed = attempt().catch(async (error: unknown) => {
      if (!(error instanceof RunnerCapacityWait)) throw error;
      await f.until(() => f.cancelAcknowledged());
      return attempt();
    });
    await f.until(() => f.placed.length === 2);
    expect(await f.commandCount("cancel")).toBe(1);
    const placed = f.placed[1]!;
    expect(placed.type === "run" ? placed.prompt : undefined).toBe(
      `Run the Closeout checks at ${f.head}.`,
    );
    expect(placed.generation).toBe(stale.generation + 1);
    await f.finish(placed, { candidateSha: f.head, closeoutReport: REPORT });
    expect(await resumed).toMatchObject({ closeoutReport: REPORT });
  } finally {
    await f.close();
  }
}, 60_000);

const ROUTE = {
  name: "docs",
  paths: ["docs/**"],
  maxFiles: 3,
  maxLines: 80,
  highRiskGlobs: ["infra/**"],
};

test("a checks command carries the route, and one kept with another route is cancelled and placed again", async () => {
  const f = await fixture(false, true);
  try {
    const checks = (signal: AbortSignal, closeoutRoute?: typeof ROUTE): RunAgentOptions => {
      const { profile: _, ...accountless } = f.checks(signal);
      return {
        ...accountless,
        checksCommand: { rulecheckMode: "enforce" },
        ...(closeoutRoute ? { closeoutRoute } : {}),
      };
    };
    const stale = await shutDownMidCommand(f, (signal) => checks(signal, ROUTE));
    expect(stale).toMatchObject({ type: "checks", closeoutRoute: ROUTE });
    await restartWithRunnerHolding(f);

    const widened = { ...ROUTE, maxFiles: 4 };
    const attempt = () =>
      f.services.backend.forItem(f.item.id)(checks(new AbortController().signal, widened));
    const resumed = attempt().catch(async (error: unknown) => {
      if (!(error instanceof RunnerCapacityWait)) throw error;
      await f.until(() => f.cancelAcknowledged());
      return attempt();
    });
    await f.until(() => f.placed.length === 2);
    expect(await f.commandCount("cancel")).toBe(1);
    const placed = f.placed[1]!;
    expect(placed).toMatchObject({ type: "checks", closeoutRoute: widened });
    expect(placed.generation).toBe(stale.generation + 1);
    await f.finish(placed, { closeoutReport: REPORT });
    expect(await resumed).toMatchObject({ closeoutReport: REPORT });
  } finally {
    await f.close();
  }
}, 60_000);

test("a verifying item whose runner lease ran past its grace re-verifies as before", async () => {
  const f = await fixture();
  try {
    await shutDownMidCommand(f, f.review);
    expect(await f.commandCount("cancel")).toBe(0);
    const later = await f.expireRunnerLease();
    await prepareShutdown(f.db, later);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "verifying",
      checkpoint: { phase: "verifying", wipCommit: f.head },
    });
    expect((await getRun(f.db, f.run.id))?.status).toBe("lost");
    await f.restart();
    expect(await recoverOnStartup(f.db, later)).toEqual([{ type: "reverify", resumed: true }]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "verifying",
      recoveryAttempts: 1,
    });
    const open = (await listJobs(f.db)).filter((job) => job.status === "pending");
    expect(open.map((job) => job.queue)).toEqual(["run.reverify"]);
    expect(open[0]!.payload).toMatchObject({ itemId: f.item.id, recheckHead: true });
    await f.restart();
    expect(await recoverOnStartup(f.db, later + 1_000)).toEqual([{ type: "ask_restart" }]);
    expect((await listJobs(f.db)).some((job) => job.queue === "run.resume")).toBe(false);
  } finally {
    await f.close();
  }
}, 60_000);

test("a review command carries the brief and earlier findings, and no route", async () => {
  const earlier = [
    {
      severity: "P1" as const,
      location: "app.txt:1",
      explanation: "wrong constant",
      head: "c".repeat(40),
      status: "open" as const,
    },
  ];
  const f = await fixture();
  try {
    const options = f.review(new AbortController().signal);
    const base = options.reviewCommand!.base;
    const running = f.services.backend.forItem(f.item.id)({
      ...options,
      reviewCommand: { base, brief: "Issue: PAS-1", earlier },
      closeoutRoute: ROUTE,
    });
    await f.until(() => f.placed.length === 1);
    const command = f.placed[0]!;
    expect(command.type === "review" && command.reviewCommand).toEqual({
      base,
      brief: "Issue: PAS-1",
      earlier,
    });
    expect("closeoutRoute" in command).toBe(false);
    await f.finish(command, { reviewText: REVIEW_TEXT });
    expect(await running).toMatchObject({ stopReason: "end_turn" });
  } finally {
    await f.close();
  }
}, 60_000);

test.each(["shadow", "enforce"] as const)(
  "a %s checks run sends an accountless command and returns its report without a transcript",
  async (rulecheckMode) => {
    const f = await fixture(false, true);
    try {
      const checks = f.checks(new AbortController().signal);
      const { profile: _, ...accountless } = checks;
      const running = f.services.backend.forItem(f.item.id)({
        ...accountless,
        checksCommand: { rulecheckMode },
        fromCi: ["test"],
        carried: ["lint"],
      });
      await f.until(() => f.placed.length === 1);
      const command = f.placed[0]!;
      expect(command).toMatchObject({
        type: "checks",
        closeoutRulesFirst: true,
        rulecheckMode,
        fromCi: ["test"],
        carried: ["lint"],
      });
      expect("profile" in command).toBe(false);
      expect("account" in command).toBe(false);
      expect("prompt" in command).toBe(false);
      await f.finish(command, { closeoutReport: REPORT });
      expect(await running).toMatchObject({ stopReason: "end_turn", closeoutReport: REPORT });
    } finally {
      await f.close();
    }
  },
  60_000,
);

test("checks take the slot their item's finished turn left, and another item waits for it", async () => {
  const f = await fixture();
  const stop = new AbortController();
  const running: Promise<unknown>[] = [];
  try {
    const start = (itemId: string) => {
      const { profile: _, ...options } = f.checks(stop.signal);
      return f.services.backend.forItem(itemId)({
        ...options,
        itemId,
        runId: `${options.runId}-${itemId}`,
        checksCommand: { rulecheckMode: "enforce" },
      });
    };
    const occupancy = () => f.db.run((q) => runnerOccupancySteps(q, f.runnerId, Date.now()));
    const held = () =>
      f.db.run((q) => runnerSlotsHeldBetweenCommandsSteps(q, f.runnerId, Date.now()));
    await waitFor(async () => (await occupancy()).capacity === 1);
    const issuedAt = Date.now();
    await f.services.work.assign({
      type: "run",
      id: `turn-${f.item.id}`,
      itemId: f.item.id,
      runId: f.run.id,
      runnerId: f.runnerId,
      workspaceId: f.workspaceId,
      generation: 1,
      issuedAt,
      expiresAt: issuedAt + 60_000,
      repository: { id: "acme/fixture", baseSha: f.base },
      profile: { agent: "claude", model: null },
      prompt: "Make the change.",
    });
    await waitFor(() => f.placed.length === 1);
    await f.services.work.finish(f.run.id, 1);
    expect(await held()).toBe(1);
    running.push(start(f.item.id));
    await waitFor(() => f.placed.length === 2, { timeoutMs: 20_000 });
    expect(f.placed[1]!.runId).toBe(f.run.id);
    expect(await held()).toBe(0);
    const { item: newcomer } = await f.addItem("newcomer");
    expect(await f.db.run((q) => runnerHasCapacitySteps(q, f.runnerId, Date.now()))).toBe(false);
    expect(await listRunnerOverview(f.db, f.workspaceId, Date.now())).toMatchObject([
      { id: f.runnerId, slots: { used: 1, total: 1 } },
    ]);
    const warnings = spyOn(console, "warn");
    try {
      await expect(start(newcomer.id)).rejects.toBeInstanceOf(RunnerCapacityWait);
      expect(warnings).toHaveBeenCalledWith(
        "Runner placement failed",
        expect.objectContaining({
          rejected: [
            "fixture: no free capacity (work 1, unassigned 0, between commands 0, reserved 0 of 1)",
          ],
        }),
      );
    } finally {
      warnings.mockRestore();
    }
    expect(await occupancy()).toEqual({ capacity: 1, occupied: 1 });
    await f.finish(f.placed[1]!, { closeoutReport: REPORT });
    await running[0];
    await f.db.run((q) => markRunSteps(q, f.run.id, "ended", Date.now()));
    running.push(start(newcomer.id));
    await waitFor(() => f.placed.length === 3, { timeoutMs: 20_000 });
    expect(await f.commandCount("check")).toBe(2);
    await f.finish(f.placed[2]!, { closeoutReport: REPORT });
    await Promise.all(running);
  } finally {
    stop.abort();
    await Promise.allSettled(running);
    await f.close();
  }
}, 60_000);

const READ_PROMPT = "`gh` reads this task's repositories on GitHub through Paws.";

for (const [turn, agentRead, repository, told] of [
  ["a turn may read the code host", true, HOSTED, READ_PROMPT],
  [
    "without a command line tool for the code host a turn is told",
    false,
    HOSTED,
    NO_HOST_READ_PROMPT,
  ],
  ["a turn on a local folder has no code host to read", true, FOLDER, null],
] as const)
  test(
    turn,
    async () => {
      const f = await fixture(agentRead, false, 1, repository);
      const stop = new AbortController();
      const { networkGit: _, ...work } = f.checks(stop.signal);
      const running = f.services.backend
        .forItem(f.item.id)({ ...work, githubRead: { prompt: READ_PROMPT } })
        .catch((error: unknown) => error);
      try {
        await f.until(() => f.placed.length === 1);
        const command = f.placed[0]!;
        if (command.type !== "run") throw new Error(`Expected a run, got ${command.type}.`);
        expect(command.githubRead).toBe(told === READ_PROMPT ? true : undefined);
        expect(
          [READ_PROMPT, NO_HOST_READ_PROMPT].filter((line) => command.prompt.includes(line)),
        ).toEqual(told === null ? [] : [told]);
      } finally {
        stop.abort();
        await running;
        await f.close();
      }
    },
    60_000,
  );

test("a turn that Paws attaches to again after a restart keeps its command and its reads", async () => {
  const f = await fixture(true);
  try {
    const withRead = (signal: AbortSignal) => ({
      ...f.checks(signal),
      githubRead: { prompt: READ_PROMPT },
    });
    const command = await shutDownMidCommand(f, withRead);
    expect(command.type === "run" && command.githubRead).toBe(true);
    await restartWithRunnerHolding(f);
    const resumed = f.services.backend.forItem(f.item.id)(withRead(new AbortController().signal));
    await f.finish(command, { candidateSha: f.head, closeoutReport: REPORT });
    expect(await resumed).toMatchObject({ stopReason: "end_turn", closeoutReport: REPORT });
    expect(f.placed).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("a Closeout check fenced after restart is placed again without a setup timeout", async () => {
  const f = await fixture();
  try {
    const stale = await shutDownMidCommand(f, f.checks);
    await restartWithRunnerHolding(f);
    await f.services.work.finish(stale.runId, stale.generation);
    const resumed = f.services.backend.forItem(f.item.id)(f.checks(new AbortController().signal));
    await f.until(() => f.placed.length === 2);
    const placed = f.placed[1]!;
    expect(placed.generation).toBe(stale.generation + 1);
    await f.finish(placed, { candidateSha: f.head, closeoutReport: REPORT });
    expect(await resumed).toMatchObject({ closeoutReport: REPORT });
  } finally {
    await f.close();
  }
}, 60_000);

test("a stage with its own name runs from its declared needs, and one the runner can't serve sends no command", async () => {
  const setup = await fixture();
  const controller = new AbortController();
  const agent = setup.services.backend.forItem(setup.item.id);
  const readOnly = {
    workspace: "read-only",
    tools: false,
    checkpoint: false,
    resume: false,
  } as const;
  try {
    for (const [needs, reason] of [
      [{ ...readOnly, tools: true, resume: true }, "needs tools, resume, which a read-only turn"],
      [{ ...readOnly, workspace: "branch" }, "needs a branch workspace, not the reviewer's"],
    ] as const)
      expect(
        await agent({
          ...setup.review(controller.signal),
          stage: { name: "black-box", needs },
        }).catch(String),
      ).toContain(`Stage black-box ${reason}`);
    expect(await setup.commandCount()).toBe(0);

    const turn = agent({
      ...setup.review(controller.signal),
      stage: { name: "black-box", needs: readOnly },
    });
    await setup.until(() => setup.placed.length === 1);
    expect(setup.placed[0]!.type).toBe("review");
    await setup.say(setup.placed[0]!, 1, REVIEW_TEXT);
    await setup.finish(setup.placed[0]!, {});
    expect((await turn).stopReason).toBe("end_turn");
  } finally {
    controller.abort();
    await setup.close();
  }
}, 30_000);

test("a branch stage gets a run command without the tools and checkpoints it does not need", async () => {
  const setup = await fixture();
  const controller = new AbortController();
  try {
    const turn = setup.services.backend
      .forItem(setup.item.id)({
        ...setup.checks(controller.signal),
        profile: { agent: "claude", model: "review-model" },
        checkpoint: true,
        fromCi: ["test"],
        stage: {
          name: "format",
          needs: { workspace: "branch", tools: false, checkpoint: false, resume: false },
        },
      })
      .catch((error: unknown) => error);
    await setup.until(() => setup.placed.length === 1);
    expect(setup.placed[0]).toMatchObject({ type: "run", checkpoint: false });
    expect(setup.placed[0]).not.toHaveProperty("fromCi");
    controller.abort();
    await turn;
  } finally {
    controller.abort();
    await setup.close();
  }
}, 30_000);

test("a signed check tool returns its private output without the issue publication hook", async () => {
  const f = await fixture();
  try {
    const download = { url: "https://example.com/check", sha256: "a".repeat(64) };
    const checksCommand = stageToolCommand(
      { name: "scan", version: "1.0.0", downloads: { x64: download, arm64: download } },
      { tool: "scan", on: "base", args: ["--json"] },
    );
    const request = {
      ...f.checks(new AbortController().signal),
      profile: undefined,
      checksCommand,
      checkToolHead: f.head,
    };
    await expect(f.services.backend.forItem(f.item.id)(request)).rejects.toThrow(
      "shared runners are not supported",
    );
    expect(f.placed).toHaveLength(0);
    await f.dedicateRunner();
    const completed = f.services.backend.forItem(f.item.id)(request);
    await f.until(() => f.placed.length === 1);
    const command = f.placed[0]!;
    if (command.type !== "checks") throw new Error("Expected a checks command");
    expect(command.repository).toMatchObject({ baseSha: f.head, mainSha: f.base });
    expect(command.tool).toEqual(checksCommand.tool);
    const bytes = Buffer.from("{}");
    const artifact = {
      id: randomUUID(),
      path: "scan.out",
      displayName: "scan.out",
      mimeType: "application/octet-stream",
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      attachToIssue: false,
    };
    await f.services.artifacts.upload({
      runnerId: f.runnerId,
      runId: command.runId,
      token: await f.grant(command),
      chunk: { generation: command.generation, artifact, index: 0, data: bytes.toString("base64") },
    });
    await f.services.work.event({
      runnerId: f.runnerId,
      runId: command.runId,
      generation: command.generation,
      token: await f.grant(command),
      sequence: 1,
      event: { type: "artifact", artifact },
    });
    await f.finish(command, {
      toolReport: { name: "scan", exitCode: 0, durationMs: 10, output: artifact, stderrTail: "" },
    });
    expect(await stageToolResult("scan", await completed)).toMatchObject({
      stdout: "{}",
      stderr: "",
      exitCode: 0,
    });
    expect(f.placed).toHaveLength(1);
    expect(f.events.filter((event) => event.type === "prompt_complete")).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);
