import { attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { generateKeyPairSync } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { runAgent, type RunAgentResult } from "../src/acp";
import {
  CODE_CHANGES_ONLY,
  JOB_KIND,
  repositoryIdOf,
  RunnerCapacityWait,
  type Clock,
} from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  enqueueJob,
  getWorkItem,
  getWorkItemRepositorySteps,
  insertQueuedItem,
  insertRun,
  listItemHolds,
  listJobs,
  listWorkItems,
  openRunnerWorkCommandSteps,
  applyWorkItemEventSteps,
  runnerHasCapacitySteps,
  wakeRunnerSlotWaitsSteps,
  type Db,
} from "../src/db";
import { createRunnerPlacement, PlacementRaceError } from "../src/runner-placement";
import { createRunnerWork } from "../src/runner-work";
import { createAdmission, dispatch } from "../src/scheduler";
import { copySeededRepo } from "./e2e-harness";
import { EMPTY_CLOSEOUT_POLICY, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";
import { savedWithoutCode, seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(slots: number, count: number, beforeAssignment?: () => Promise<void>) {
  const pawsRoot = tempHome();
  const origin = join(tempHome(), "origin.git");
  await copySeededRepo({ ".agents/closeout.yaml": EMPTY_CLOSEOUT_POLICY }, origin);
  const { db, close } = await tempStore();
  const { pair, workspace } = await workspaceWithRunners(db);
  const runnerId = await pair("agentbox", slots, null, "none");
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const [owner, repo] = REPOSITORY.split("/") as [string, string];
  const jobs = new JobLoop(db, clock, { concurrency: 4, pollMs: 5 });
  const outbox = new OutboxDispatcher(db, clock);
  const issues: TestIssue[] = Array.from({ length: count }, (_, index) => ({
    id: `issue-${index}`,
    identifier: `ENG-${index + 1}`,
    title: `Task ${index + 1}`,
    description: null,
  }));
  const lease = (runId: string) => ({
    runId,
    runnerId,
    workspaceId: workspace.id,
    generation: 1,
    runnerFence: 0,
    commandId: runId,
    leaseUntil: Date.now() + 3_600_000,
  });
  const occupy = (runId: string) =>
    seed(db, (q) => q.orm.insert(q.t.runnerWork).values(lease(runId)));
  const states: number[] = [];
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const agent = async (options: { runId: string; itemId: string }): Promise<RunAgentResult> => {
    await beforeAssignment?.();
    await db.transaction(function* (q) {
      if (!(yield* runnerHasCapacitySteps(q, runnerId, Date.now(), options.runId)))
        throw new RunnerCapacityWait([runnerId]);
      yield* q.exec(q.orm.insert(q.t.runnerWork).values(lease(options.runId)));
      yield* applyWorkItemEventSteps(q, options.itemId, "dispatched");
    });
    states.push((await listWorkItems(db)).filter((row) => row.state === "running").length);
    await released;
    throw new Error("the fake runner stops after the dispatch");
  };
  const orchestrator = attachTestWork({
    store: db,
    admission: createAdmission({ db }),
    jobs,
    outbox,
    clock,
    pawsRoot,
    issues,
    repositories: [{ owner, repo, remoteUrl: origin }],
    launch: () => ({ command: "false", args: [], env: process.env }),
    journal: () => {},
    remoteExecution: {
      dispatchOnAssignment: true,
      agentForItem: (itemId) => (input) => agent({ ...input, itemId }),
      agentForSession: () => runAgent,
    },
  });
  const controller = new AbortController();
  let loop: Promise<void> | undefined;
  const run = () => {
    loop = jobs.run(controller.signal);
  };
  cleanups.push(async () => {
    controller.abort();
    release();
    await loop;
    await orchestrator.shutdown();
    await close();
    await rm(pawsRoot, { recursive: true, force: true });
  });
  for (const issue of issues) await orchestrator.startIssue(issue.id);
  const pass = () => dispatch(db, { now: Date.now(), admission: createAdmission({ db }) });
  return { db, jobs, orchestrator, runnerId, occupy, states, run, pass };
}

function dispatchedEvents(db: Db, itemId: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ event: q.t.workItemEvent.event })
        .from(q.t.workItemEvent)
        .where(eq(q.t.workItemEvent.itemId, itemId))
        .orderBy(q.t.workItemEvent.id),
    ),
  );
}

test("a start that finds its runner full stays queued with the wait reason, then runs once a slot frees", async () => {
  let takeLastSlot = async () => {};
  const { db, jobs, runnerId, occupy, states, run, pass } = await fixture(1, 1, () =>
    takeLastSlot(),
  );
  const item = (await listWorkItems(db))[0]!;
  const other = await insertQueuedItem(db, { id: "other", now: Date.now() });
  const otherRun = await insertRun(db, { itemId: other.id, now: Date.now(), status: "active" });
  takeLastSlot = async () => {
    takeLastSlot = async () => {};
    await occupy(otherRun.id);
  };

  await jobs.tick();

  expect((await getWorkItem(db, item.id))?.state).toBe("queued");
  expect((await dispatchedEvents(db, item.id)).map((row) => row.event)).not.toContain("dispatched");
  const parked = (await listJobs(db)).find((job) => job.queue === JOB_KIND.start)!;
  expect(parked).toMatchObject({
    status: "pending",
    payload: { capacityWait: { runnerIds: [runnerId] } },
  });
  await pass();
  expect((await listItemHolds(db)).find((hold) => hold.itemId === item.id)).toMatchObject({
    reason: "slot",
    blockers: ["Waiting for a free runner"],
  });
  expect(states).toEqual([]);

  await seed(
    db,
    (q) =>
      q.orm.update(q.t.runnerWork).set({ endedAt: Date.now(), teardownConfirmedAt: Date.now() }),
    (q) => q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, otherRun.id)),
  );
  await db.transaction((q) => wakeRunnerSlotWaitsSteps(q, runnerId, Date.now()));
  await pass();
  run();
  await waitFor(() => states.length === 1, { timeoutMs: 20_000 });

  expect(states).toEqual([1]);
  expect((await dispatchedEvents(db, item.id)).map((row) => row.event)).toContain("dispatched");
}, 60_000);

test("a queued question from before Paws only made code changes ends without a runner", async () => {
  const { db, orchestrator, states } = await fixture(1, 2);
  const [question, change] = await listWorkItems(db);
  await db.run((q) => savedWithoutCode(q, question!.id));

  await orchestrator.reconcileExecution();

  expect((await getWorkItem(db, question!.id))?.state).toBe("failed");
  expect((await postedTexts(db, "error")).map(({ body }) => body)).toEqual([CODE_CHANGES_ONLY]);
  expect((await getWorkItem(db, change!.id))?.state).toBe("queued");
  expect(states).toEqual([]);
}, 60_000);

test("with two slots and four ready items at most two are ever running", async () => {
  const { db, states, run, pass } = await fixture(2, 4);
  run();
  await waitFor(
    async () => {
      await pass();
      return states.length === 2;
    },
    { timeoutMs: 20_000 },
  );
  await waitFor(
    async () => {
      await pass();
      return (await listItemHolds(db)).filter((hold) => hold.reason === "slot").length === 2;
    },
    { timeoutMs: 20_000 },
  );
  const items = await listWorkItems(db);
  expect(items.filter((item) => item.state === "running")).toHaveLength(2);
  expect(items.filter((item) => item.state === "queued")).toHaveLength(2);
  expect(Math.max(...states)).toBeLessThanOrEqual(2);
}, 60_000);

test("a running item with no runner lease for over two minutes goes back to queued", async () => {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const now = Date.now();
  const item = await insertQueuedItem(db, { id: "stuck", now });
  await applyWorkItemEvent(db, item.id, "dispatched", { now });
  const run = await insertRun(db, { itemId: item.id, now, status: "active" });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, item.id)),
  );
  await enqueueJob(db, {
    queue: JOB_KIND.start,
    payload: { itemId: item.id, capacityWait: { since: now, attempt: 0, runnerIds: ["full"] } },
    now,
  });

  await dispatch(db, { now: now + 60_000 });
  expect((await getWorkItem(db, item.id))?.state).toBe("running");

  await dispatch(db, { now: now + 121_000 });
  expect((await getWorkItem(db, item.id))?.state).toBe("queued");
  expect((await dispatchedEvents(db, item.id)).map((row) => row.event)).toEqual([
    "dispatched",
    "lease_expired",
    "restart",
  ]);
});

test("queued assignment commits placement.startedSteps before dispatched without a version race", async () => {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const { workspace, pair, queue } = await workspaceWithRunners(db);
  const runnerId = await pair("agentbox", 1, [REPOSITORY]);
  await queue("a");
  const run = await insertRun(db, { itemId: "a", now: NOW, status: "active" });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, "a")),
  );
  const before = (await getWorkItem(db, "a"))!;
  expect(before.state).toBe("queued");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const work = createRunnerWork({
    store: db,
    keyId: "k1",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32),
    now: () => NOW,
  });
  const profile = { agent: "claude" as const, model: null };
  const [selected] = await placement.candidates({
    itemId: "a",
    role: "implementer",
    purpose: "work",
    profile,
  });
  expect(selected?.id).toBe(runnerId);
  const repository = (await db.run((q) => getWorkItemRepositorySteps(q, "a")))!;
  await db.transaction((q) =>
    work.assignSteps(
      q,
      {
        type: "run",
        id: "cmd-atomic-1",
        runnerId: selected!.id,
        workspaceId: workspace.id,
        runId: run.id,
        itemId: "a",
        generation: 1,
        issuedAt: NOW,
        expiresAt: NOW + 60_000,
        profile,
        ...(selected!.account?.named
          ? {
              account: {
                accountId: selected!.account.accountId,
                bindingId: selected!.account.bindingId,
              },
            }
          : {}),
        repository: { id: repositoryIdOf(repository), baseSha: "a".repeat(40) },
        prompt: "Implement",
      },
      true,
      function* (tx) {
        yield* placement.startedSteps(tx, {
          commandId: "cmd-atomic-1",
          runnerId: selected!.id,
          itemId: "a",
          runId: run.id,
          profile,
          ...(selected!.account ? { account: selected!.account } : {}),
          role: "implementer",
          purpose: "work",
          startedAt: NOW,
        });
      },
    ),
  );
  const after = (await getWorkItem(db, "a"))!;
  expect(after.state).toBe("running");
  expect(after.version).toBe(before.version + 1);
  expect((await db.run((q) => openRunnerWorkCommandSteps(q, run.id)))?.runnerId).toBe(runnerId);
  const usage = await db.run((q) =>
    q.all(
      q.orm
        .select({ commandId: q.t.runnerExecutionUsage.commandId })
        .from(q.t.runnerExecutionUsage)
        .where(eq(q.t.runnerExecutionUsage.commandId, "cmd-atomic-1")),
    ),
  );
  expect(usage).toEqual([{ commandId: "cmd-atomic-1" }]);
});

test("a placement race during queued assignment rolls back runner work and leaves the item queued", async () => {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const { workspace, pair, queue } = await workspaceWithRunners(db);
  await pair("agentbox", 1, [REPOSITORY]);
  await queue("b");
  const run = await insertRun(db, { itemId: "b", now: NOW, status: "active" });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, "b")),
  );
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const work = createRunnerWork({
    store: db,
    keyId: "k1",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32),
    now: () => NOW,
  });
  const profile = { agent: "claude" as const, model: null };
  const [selected] = await placement.candidates({
    itemId: "b",
    role: "implementer",
    purpose: "work",
    profile,
  });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ version: 99 }).where(eq(q.t.workItem.id, "b")),
  );
  const repository = (await db.run((q) => getWorkItemRepositorySteps(q, "b")))!;
  await expect(
    db.transaction((q) =>
      work.assignSteps(
        q,
        {
          type: "run",
          id: "cmd-atomic-2",
          runnerId: selected!.id,
          workspaceId: workspace.id,
          runId: run.id,
          itemId: "b",
          generation: 1,
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          profile,
          ...(selected!.account?.named
            ? {
                account: {
                  accountId: selected!.account.accountId,
                  bindingId: selected!.account.bindingId,
                },
              }
            : {}),
          repository: { id: repositoryIdOf(repository), baseSha: "b".repeat(40) },
          prompt: "Implement",
        },
        true,
        function* (tx) {
          yield* placement.startedSteps(tx, {
            commandId: "cmd-atomic-2",
            runnerId: selected!.id,
            itemId: "b",
            runId: run.id,
            profile,
            ...(selected!.account ? { account: selected!.account } : {}),
            role: "implementer",
            purpose: "work",
            startedAt: NOW,
          });
        },
      ),
    ),
  ).rejects.toThrow(PlacementRaceError);
  expect((await getWorkItem(db, "b"))?.state).toBe("queued");
  expect(await db.run((q) => openRunnerWorkCommandSteps(q, run.id))).toBeNull();
});
