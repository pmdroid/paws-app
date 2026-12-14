import { boundResultSubmissions } from "./bound-runner-account";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { count, eq, sql } from "drizzle-orm";
import type { AcpEvent } from "../src/acp";
import { PawsShutdown, RunnerCapacityWait, type ResponseTaskMode } from "../src/core";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  getRun,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listJobs,
  openPawsStore,
  prepareShutdown,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerCapacity,
  recoverOnStartup,
  saveTaskMode,
  stopInstance,
  type Db,
} from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { createRunnerPlacement, type RunnerPlacement } from "../src/runner-placement";
import {
  HOST_TOOL_LIMITS,
  RUNNER_LEASE_GRACE_MS,
  type RunnerCommand,
  type RunnerEvent,
} from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { PLANNING_PLACES } from "../src/scheduler";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { seed } from "./pglite-fixtures";
import { copyMigratedPglite } from "./pglite";

const ANSWER = "Before the restart. After the restart.";
const TRANSCRIPT_TIME = "2026-11-03T18:09:14.123Z";
const TRANSCRIPT = Buffer.from(
  `${JSON.stringify({
    type: "acp",
    t: TRANSCRIPT_TIME,
    event: {
      type: "session_update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
    },
  })}\n`,
);

const REPOSITORY = { owner: "acme", repo: "paws", remoteUrl: "https://github.com/acme/paws.git" };

/** `queued` starts the item queued with an active run and binds a repository, as a start does. */
async function fixture(
  pollIntervalMs: number | null = 5,
  queued?: {
    mode: ResponseTaskMode;
    planScope?: "project";
    admitted?: (db: Db, runnerId: string, workspace: string) => Promise<void>;
  },
) {
  const root = mkdtempSync(join(tmpdir(), "paws-response-restart-"));
  const path = join(root, "pglite");
  await copyMigratedPglite(path);
  let store = await openPawsStore({ url: null, pgliteDir: path });
  let db = store.store;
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
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
  });
  const enrollment = { name: "fixture", csr: (await createRunnerKey(join(root, "client"))).csr };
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
  );
  const item = await insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, item.id)),
  );
  await saveTaskMode(db, item.id, queued?.mode ?? "answer", 0, queued !== undefined);
  const worktree = join(root, "task");
  mkdirSync(worktree);
  if (queued) {
    await bindWorkItemRepository(db, item.id, REPOSITORY);
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.repositoryCatalog).values({
          repository: "acme/paws",
          ...REPOSITORY,
          defaultBranch: "main",
          refreshedAt: now,
        }),
      (q) =>
        q.orm.update(q.t.workItem).set({ state: "queued" }).where(eq(q.t.workItem.id, item.id)),
      (q) =>
        q.orm
          .update(q.t.workItemTask)
          .set({ planScope: queued.planScope ?? null })
          .where(eq(q.t.workItemTask.itemId, item.id)),
    );
    const commit = "a".repeat(40);
    writeFileSync(`${worktree}.repository.json`, JSON.stringify({ ...REPOSITORY, commit }), {
      mode: 0o600,
    });
  }

  const keys = generateKeyPairSync("ed25519");
  let downloads = 0;
  let reads = 0;
  await boundPlacementAccounts(db);
  let admissions = 0;
  const admitted = (placement: RunnerPlacement): RunnerPlacement => ({
    ...placement,
    async candidates(request) {
      const chosen = await placement.candidates(request);
      if (queued?.admitted && request.purpose === "work" && chosen.length && ++admissions === 2)
        await queued.admitted(db, runnerId, workspace.id);
      return chosen;
    },
  });
  async function open() {
    const instanceId = await runnerFixtureInstance(db);
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
    });
    boundHeartbeat(db, work);
    const results = createRunnerResults({ store: db, work });
    const read = results.read.bind(results);
    results.read = (...args) => (reads++, read(...args));
    const health = createRunnerHealth({ store: db, work });
    boundResultSubmissions(db, results, health);
    const backend = createRemoteAgentRunner({
      store: db,
      instanceId,
      work,
      results,
      health,
      placement: admitted(createRunnerPlacement({ store: db })),
      pollIntervalMs: pollIntervalMs ?? undefined,
      async fetchCandidate() {
        throw new Error("A response task has no candidate");
      },
      transcripts: {
        async download() {
          downloads++;
          return TRANSCRIPT;
        },
      },
    });
    return { work, results, backend, instanceId };
  }
  let services = await open();

  // The runner keeps heartbeating and acknowledging while Paws restarts.
  const tasks: Extract<RunnerCommand, { type: "task" }>[] = [];
  const sim = { stopped: false, paused: false };
  const handled = new Set<string>();
  const beat = async () => {
    const { work } = services;
    await work.heartbeat(runnerId);
    for (const envelope of await work.commands(runnerId)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (handled.has(command.id)) continue;
      handled.add(command.id);
      await work.acknowledge(runnerId, command.id);
      if (command.type === "task") tasks.push(command);
    }
  };
  let beating: Promise<void> = Promise.resolve();
  const runner = (async () => {
    while (!sim.stopped) {
      if (!sim.paused) {
        beating = beat();
        await beating;
      }
      await Bun.sleep(5);
    }
  })();

  const events: AcpEvent[] = [];
  const options = (signal: AbortSignal) => ({
    role: "implementer" as const,
    itemId: item.id,
    runId: run.id,
    prompt: "Answer the question",
    worktreePath: worktree,
    pawsRoot: root,
    profile: { agent: "claude" as const, model: null },
    readOnly: true,
    checkpoint: false as const,
    signal,
    onEvent(event: AcpEvent) {
      events.push(event);
    },
  });
  const until = async (ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 2_000 && !(await ready()); i++) await Bun.sleep(5);
    if (!(await ready())) throw new Error("Timed out");
  };
  const commandCount = async (kind?: string) =>
    (
      await db.run((q) =>
        q.one(
          q.orm
            .select({ count: count() })
            .from(q.t.runnerCommand)
            .where(kind === undefined ? undefined : eq(q.t.runnerCommand.kind, kind)),
        ),
      )
    )?.count ?? 0;
  const runnerWork = async () =>
    await db.run((q) =>
      q.one(q.orm.select().from(q.t.runnerWork).where(eq(q.t.runnerWork.runId, run.id))),
    );
  const consumed = async () => (await runnerWork())?.consumedSequence ?? 0;

  return {
    root,
    runnerId,
    item,
    run,
    tasks,
    sim,
    events,
    options,
    until,
    commandCount,
    runnerWork,
    open,
    consumed,
    downloads: () => downloads,
    reads: () => reads,
    get db() {
      return db;
    },
    get services() {
      return services;
    },
    async say(
      command: Extract<RunnerCommand, { type: "task" }>,
      sequence: number,
      text: string,
      t?: string,
    ) {
      return services.work.event({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: (
          await services.work.issueGrant({
            runnerId,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          })
        ).token,
        sequence,
        event: {
          type: "activity",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          ...(t === undefined ? {} : { t }),
        } as RunnerEvent,
      });
    },
    async finish(command: Extract<RunnerCommand, { type: "task" }>) {
      return services.results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: (
          await services.work.issueGrant({
            runnerId,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          })
        ).token,
        result: {
          executionId: workspaceId(),
          commandId: command.id,
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          identity: { session: `session-${command.id}`, model: "fixture", provider: "fixture" },
        },
      });
    },
    async restart() {
      sim.paused = true;
      await beating;
      await store.close();
      store = await openPawsStore({ url: null, pgliteDir: path });
      db = store.store;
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

const messages = (events: AcpEvent[]) =>
  events.flatMap((event) => (event.type === "progress" && event.messageChunk ? [event.text] : []));

test("an answer task mid-turn keeps running through a Paws restart and finishes once", async () => {
  const f = await fixture();
  try {
    const shutdown = new AbortController();
    const first = f.services.backend
      .forItem(f.item.id)(f.options(shutdown.signal))
      .then(
        () => null,
        (error: unknown) => error,
      );
    await f.until(() => f.tasks.length === 1);
    const command = f.tasks[0]!;
    await f.say(command, 1, "Before the restart.");
    await f.until(async () => (await f.consumed()) === 1);
    expect(await f.say(command, 1, "Before the restart.", "2026-11-03T18:09:13.000Z")).toEqual({
      duplicate: true,
    });
    shutdown.abort(new PawsShutdown());
    expect(await first).not.toBeNull();
    expect(await f.commandCount("cancel")).toBe(0);

    await prepareShutdown(f.db);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    expect((await getRun(f.db, f.run.id))?.status).toBe("active");
    await f.restart();
    expect(await recoverOnStartup(f.db)).toEqual([
      { type: "resume", freshSession: true, checkpoint: null, reattach: true },
    ]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    expect(
      (await listJobs(f.db)).filter(
        (job) => job.queue === "run.resume" && job.status === "pending",
      ),
    ).toHaveLength(1);

    const commands = await f.commandCount();
    f.events.length = 0;
    const resumed = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
    await f.say(command, 2, "After the restart.");
    expect(await f.finish(command)).toEqual({ duplicate: false });
    const result = await resumed;

    expect(result).toMatchObject({ stopReason: "end_turn", agentExited: true });
    // The resume read on from the consumed event, on the same command.
    expect(f.tasks).toHaveLength(1);
    expect(await f.commandCount()).toBe(commands);
    expect(messages(f.events)).toEqual(["After the restart."]);
    const answers = f.events.filter(
      (event) =>
        event.type === "session_update" &&
        event.update.sessionUpdate === "agent_message_chunk" &&
        event.update.content.type === "text" &&
        event.update.content.text === ANSWER,
    );
    expect(answers).toHaveLength(1);
    expect(f.events.filter((event) => event.type === "prompt_complete")).toHaveLength(1);
    expect(f.downloads()).toBe(1);
    const transcript = readFileSync(join(f.root, "runs", f.run.id, "acp.jsonl"), "utf8");
    expect(transcript).toContain(TRANSCRIPT.toString());
    expect(
      transcript
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((line) => line.type === "acp").t,
    ).toBe(TRANSCRIPT_TIME);
    expect((await f.runnerWork())?.endedAt).not.toBeNull();
    expect(
      await f.db.run((q) =>
        q.all(q.orm.select().from(q.t.runnerResult).where(eq(q.t.runnerResult.runId, f.run.id))),
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("an answer task whose runner lease ran past its grace resumes from the start", async () => {
  const f = await fixture();
  try {
    const shutdown = new AbortController();
    const first = f.services.backend
      .forItem(f.item.id)(f.options(shutdown.signal))
      .then(
        () => null,
        (error: unknown) => error,
      );
    await f.until(() => f.tasks.length === 1);
    shutdown.abort(new PawsShutdown());
    expect(await first).not.toBeNull();
    expect(await f.commandCount("cancel")).toBe(0);

    f.sim.paused = true;
    const later = (await f.runnerWork())!.leaseUntil + RUNNER_LEASE_GRACE_MS + 1_000;
    await prepareShutdown(f.db, later);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("recovering");
    await f.restart();
    expect(await recoverOnStartup(f.db, later)).toEqual([
      { type: "resume", freshSession: true, checkpoint: null },
    ]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({ recoveryAttempts: 1 });
  } finally {
    await f.close();
  }
}, 60_000);

test("a stopped reader cannot cancel, finish or publish after a successor attaches", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const attached = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const abort = new AbortController();
  const stop = new AbortController();
  const { backend, results, instanceId } = f.services;
  const read = results.read;
  results.read = async (...args) => {
    reading.resolve();
    await gate.promise;
    return read(...args);
  };
  const old = backend
    .forItem(f.item.id)(f.options(abort.signal))
    .catch((error: unknown) => error);
  let successor: ReturnType<ReturnType<typeof backend.forItem>> | undefined;
  try {
    await reading.promise;
    await f.until(() => f.tasks.length === 1);
    const candidate = await f.open();
    const run = candidate.backend.forItem(f.item.id);
    await expect(run(f.options(abort.signal))).rejects.toBeInstanceOf(RunnerCapacityWait);
    await stopInstance(f.db, instanceId, Date.now());
    successor = run({
      ...f.options(stop.signal),
      async testLane(lane) {
        expect(lane.attached).toBe(true);
        attached.resolve();
        await publish.promise;
      },
    });
    await attached.promise;
    await f.say(f.tasks[0]!, 1, "After takeover.");
    await f.finish(f.tasks[0]!);
    abort.abort();
    gate.resolve();
    expect(await old).toBeInstanceOf(RunnerCapacityWait);
    expect(await f.commandCount("cancel")).toBe(0);
    expect(await f.commandCount("checkpoint")).toBe(0);
    expect((await f.runnerWork())?.endedAt).toBeNull();
    expect(messages(f.events)).toEqual([]);
    publish.resolve();
    expect((await successor).stopReason).toBe("end_turn");
    expect(messages(f.events)).toEqual(["After takeover."]);
    expect(f.tasks).toHaveLength(1);
  } finally {
    abort.abort();
    gate.resolve();
    stop.abort();
    publish.resolve();
    await Promise.allSettled([old, successor]);
    await f.close();
  }
}, 60_000);

async function started(f: Awaited<ReturnType<typeof fixture>>) {
  const run = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
  await f.until(() => f.tasks.length === 1);
  return { run, command: f.tasks[0]! };
}

test("a notified run reads on each committed event and result, not every 250 ms", async () => {
  const f = await fixture(null);
  try {
    const { run, command } = await started(f);
    await f.say(command, 1, "Woken.");
    await f.until(async () => (await f.consumed()) === 1);
    await f.finish(command);
    expect(await run).toMatchObject({ stopReason: "end_turn" });
    expect(messages(f.events)).toEqual(["Woken."]);
  } finally {
    await f.close();
  }
}, 60_000);

test("a run whose notification is missed completes on the 5 s check with few reads", async () => {
  const f = await fixture(null);
  try {
    const { run, command } = await started(f);
    await f.db.orm.execute(sql`ALTER TABLE runner_result DISABLE TRIGGER runner_result_notifies`);
    const before = f.reads();
    await f.finish(command);
    expect(await run).toMatchObject({ stopReason: "end_turn" });
    expect(f.reads() - before).toBeLessThanOrEqual(4);
  } finally {
    await f.close();
  }
}, 60_000);

test("a result committed while Paws is down completes the reattached run", async () => {
  const f = await fixture(null);
  try {
    const shutdown = new AbortController();
    const first = f.services.backend
      .forItem(f.item.id)(f.options(shutdown.signal))
      .catch((error: unknown) => error);
    await f.until(() => f.tasks.length === 1);
    shutdown.abort(new PawsShutdown());
    await first;
    await prepareShutdown(f.db);
    await f.finish(f.tasks[0]!);
    await f.restart();
    await recoverOnStartup(f.db);
    const resumed = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
    expect(await resumed).toMatchObject({ stopReason: "end_turn" });
    expect(f.tasks).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("a result committed before the deadline completes a turn reattached after it", async () => {
  const f = await fixture(null);
  try {
    const shutdown = new AbortController();
    const first = f.services.backend
      .forItem(f.item.id)(f.options(shutdown.signal))
      .catch((error: unknown) => error);
    await f.until(() => f.tasks.length === 1);
    shutdown.abort(new PawsShutdown());
    await first;
    await prepareShutdown(f.db);
    await f.finish(f.tasks[0]!);
    await f.restart();
    await recoverOnStartup(f.db);
    const wait = (await listJobs(f.db)).find(
      (job) => job.queue === "runner.turn" && job.status === "pending",
    )!;
    const past = Date.now() - 1_000;
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.job)
        .set({ payload: { ...(wait.payload as object), deadline: past } })
        .where(eq(q.t.job.id, wait.id)),
    );
    const resumed = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
    expect(await resumed).toMatchObject({ stopReason: "end_turn" });
    expect(f.tasks).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

for (const mode of ["plan", "answer"] as const)
  test(`a queued ${mode} item with an active run and a repository is placed on a free runner`, async () => {
    const f = await fixture(5, { mode });
    try {
      expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
        state: "queued",
        currentRunId: f.run.id,
      });
      expect((await getRun(f.db, f.run.id))?.status).toBe("active");
      const turn = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
      await f.until(() => f.tasks.length === 1);
      expect(f.tasks[0]).toMatchObject({
        runId: f.run.id,
        purpose: mode,
        repository: { owner: "acme", repo: "paws" },
      });
      expect(await f.finish(f.tasks[0]!)).toEqual({ duplicate: false });
      expect(await turn).toMatchObject({ stopReason: "end_turn" });
    } finally {
      await f.close();
    }
  }, 60_000);

const fakeTool = { name: "fake_consult", description: "Ask a fake agent.", inputSchema: {} };

for (const planScope of ["project", undefined] as const)
  test(`a ${planScope ?? "plain"} plan task ${planScope ? "is offered host tools and gets the answer" : "carries no host tools"}`, async () => {
    const f = await fixture(5, { mode: "plan", ...(planScope ? { planScope } : {}) });
    try {
      const calls: unknown[] = [];
      const turn = f.services.backend.forItem(f.item.id)({
        ...f.options(new AbortController().signal),
        hostTools: {
          definitions: [fakeTool],
          async call(name: string, args: Record<string, unknown>) {
            calls.push({ name, args });
            return { text: "x".repeat(HOST_TOOL_LIMITS.answerBytes + 10) };
          },
        },
      });
      await f.until(() => f.tasks.length === 1);
      const command = f.tasks[0]!;
      expect(command.tools).toEqual(planScope ? [fakeTool] : undefined);
      const access = {
        runnerId: f.runnerId,
        runId: command.runId,
        generation: command.generation,
        token: (
          await f.services.work.issueGrant({
            runnerId: f.runnerId,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          })
        ).token,
      };
      const call = f.services.work.event({
        ...access,
        sequence: 1,
        event: { type: "tool", name: fakeTool.name, arguments: { agent: "codex" } },
      });
      if (planScope) {
        await call;
        await f.until(
          async () => (await f.services.results.answered(command.runId, 1, 1)) !== null,
        );
        const answer = JSON.parse((await f.services.results.answered(command.runId, 1, 1))!);
        expect(calls).toEqual([{ name: fakeTool.name, args: { agent: "codex" } }]);
        expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(HOST_TOOL_LIMITS.answerBytes);
      } else {
        await expect(call).rejects.toThrow("Response task event is not authorized");
        expect(calls).toEqual([]);
      }
      expect(await f.finish(command)).toEqual({ duplicate: false });
      expect(await turn).toMatchObject({ stopReason: "end_turn" });
    } finally {
      await f.close();
    }
  }, 60_000);

const fill =
  (code: number, planning: number) => async (db: Db, runnerId: string, workspace: string) => {
    for (let index = 0; index < code + planning; index++) {
      const item = await insertQueuedItem(db, { id: `occupant-${index}` });
      if (index >= code) {
        await saveTaskMode(db, item.id, "plan", 0, false);
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItemTask)
            .set({ planScope: "project" })
            .where(eq(q.t.workItemTask.itemId, item.id)),
        );
      }
      const run = await insertRun(db, { itemId: item.id, now: Date.now(), status: "active" });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: run.id,
          runnerId,
          workspaceId: workspace,
          generation: 1,
          runnerFence: 0,
          commandId: `occupant-${index}`,
          leaseUntil: Date.now() + 600_000,
        }),
      );
    }
  };

const slots = (f: Awaited<ReturnType<typeof fixture>>) =>
  recordRunnerCapacity(f.db, f.runnerId, 2, undefined, undefined, Date.now());

const refusals = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.db.run((q) =>
    q.all(
      q.orm
        .select({ failure: q.t.runFallbackAttempt.failure })
        .from(q.t.runFallbackAttempt)
        .where(eq(q.t.runFallbackAttempt.runId, f.run.id)),
    ),
  );

test("a project plan task is assigned to its owner's runner while code runs hold every slot", async () => {
  const f = await fixture(5, { mode: "plan", planScope: "project", admitted: fill(2, 0) });
  try {
    await slots(f);
    const turn = f.services.backend.forItem(f.item.id)(f.options(new AbortController().signal));
    await f.until(() => f.tasks.length === 1);
    expect(f.tasks[0]).toMatchObject({ runId: f.run.id, purpose: "plan" });
    expect(await refusals(f)).toEqual([]);
    expect(await f.finish(f.tasks[0]!)).toEqual({ duplicate: false });
    expect(await turn).toMatchObject({ stopReason: "end_turn" });
  } finally {
    await f.close();
  }
}, 60_000);

test("a project plan task is refused before assignment once the runner's planning places are leased", async () => {
  const f = await fixture(5, {
    mode: "plan",
    planScope: "project",
    admitted: fill(0, PLANNING_PLACES),
  });
  try {
    await slots(f);
    const error = await f.services.backend
      .forItem(f.item.id)(f.options(new AbortController().signal))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerCapacityWait);
    expect(f.tasks).toEqual([]);
    expect(await refusals(f)).toEqual([
      {
        failure: expect.objectContaining({
          reason: "Runner reached its planning session limit before assignment",
        }),
      },
    ]);
  } finally {
    await f.close();
  }
}, 60_000);

test("an answer task on a runner whose slots filled before assignment is still refused as busy", async () => {
  const f = await fixture(5, { mode: "answer", admitted: fill(2, 0) });
  try {
    await slots(f);
    const error = await f.services.backend
      .forItem(f.item.id)(f.options(new AbortController().signal))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerCapacityWait);
    expect(f.tasks).toEqual([]);
    expect(await refusals(f)).toEqual([
      {
        failure: expect.objectContaining({ reason: "Runner became busy before assignment" }),
      },
    ]);
  } finally {
    await f.close();
  }
}, 60_000);
