import { rm } from "node:fs/promises";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { runAgent, type RunAgentResult } from "../src/acp";
import { JOB_KIND, RunnerCapacityWait, type Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEventSteps,
  getWorkItem,
  listItemHolds,
  listJobs,
  listWorkItems,
  saveTaskMode,
  wakeRunnerSlotWaitsSteps,
  type Db,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OFFLINE = "claude-opus on agentbox: offline";

async function fixture() {
  const pawsRoot = tempHome();
  const { db, close } = await tempStore();
  const { pair } = await workspaceWithRunners(db);
  const runnerId = await pair("agentbox", 1, null);
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock, { concurrency: 1, pollMs: 5 });
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue-0",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: [],
    },
  ]);
  const wait: { reason: string | null } = { reason: OFFLINE };
  const dispatchedBy: number[] = [];
  const agent = async (options: { itemId: string }): Promise<RunAgentResult> => {
    if (wait.reason !== null) throw new RunnerCapacityWait([], undefined, [wait.reason], true);
    await db.transaction((q) => applyWorkItemEventSteps(q, options.itemId, "dispatched"));
    const running = (await listJobs(db)).find((job) => job.status === "running");
    dispatchedBy.push(running?.id ?? -1);
    throw new Error("the fake runner stops after the dispatch");
  };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot,
    tracker,
    linearTaskModes: true,
    launch: () => ({ command: "false", args: [], env: process.env }),
    journal: () => {},
    remoteExecution: {
      dispatchOnAssignment: true,
      agentForItem: (itemId) => (input) => agent({ ...input, itemId }),
      agentForSession: () => runAgent,
    },
  });
  cleanups.push(async () => {
    await orchestrator.shutdown();
    await close();
    await rm(pawsRoot, { recursive: true, force: true });
  });
  await orchestrator.onLinearEvent({
    dedupeKey: "created:0",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "session-0",
    issueId: "issue-0",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  });
  const item = (await listWorkItems(db))[0]!;
  await saveTaskMode(db, item.id, "plan");
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
  const pass = () => dispatch(db, { now: Date.now(), admission: workspaceAdmission(db) });
  const tick = async () => {
    await db.transaction((q) => wakeRunnerSlotWaitsSteps(q, runnerId, Date.now()));
    await pass();
    await jobs.tick();
  };
  return { db, item, wait, dispatchedBy, tick, pass };
}

async function restartCount(db: Db, itemId: string) {
  const rows = await db.run((q) =>
    q.all(
      q.orm
        .select({ event: q.t.workItemEvent.event })
        .from(q.t.workItemEvent)
        .where(eq(q.t.workItemEvent.itemId, itemId)),
    ),
  );
  return rows.filter((row) => row.event === "restart").length;
}

async function waitingJob(db: Db, itemId: string) {
  const live = (await listJobs(db)).filter(
    (job) =>
      (job.queue === JOB_KIND.start || job.queue === JOB_KIND.resume) &&
      (job.payload as { itemId?: string }).itemId === itemId &&
      (job.status === "pending" || job.status === "running"),
  );
  expect(live).toHaveLength(1);
  return live[0]!;
}

test("an unchanged runner wait keeps the item queued on its job, without restarts", async () => {
  const { db, item, tick, pass } = await fixture();

  await tick();
  const first = await restartCount(db, item.id);
  const job = await waitingJob(db, item.id);

  await tick();
  await tick();

  expect(await restartCount(db, item.id)).toBe(first);
  expect((await getWorkItem(db, item.id))?.state).toBe("queued");
  const same = await waitingJob(db, item.id);
  expect(same.id).toBe(job.id);
  expect(same.payload).toMatchObject({ capacityWait: { runnerIds: [] } });
  expect((await listJobs(db)).find((row) => row.id === job.id)?.status).toBe("pending");
  await pass();
  const holds = (await listItemHolds(db)).filter((hold) => hold.itemId === item.id);
  expect(holds).toEqual([expect.objectContaining({ reason: "slot" })]);
}, 60_000);

test("a changed runner wait restarts once, then waits in place", async () => {
  const { db, item, wait, tick } = await fixture();
  await tick();
  await tick();
  const before = await restartCount(db, item.id);

  wait.reason = "claude-opus on agentbox: model not offered";
  await tick();
  expect(await restartCount(db, item.id)).toBe(before + 1);
  await tick();
  await tick();
  expect(await restartCount(db, item.id)).toBe(before + 1);
}, 60_000);

test("once the runner can take the item it dispatches from the job that waited", async () => {
  const { db, item, wait, dispatchedBy, tick } = await fixture();
  await tick();
  await tick();
  const job = await waitingJob(db, item.id);

  wait.reason = null;
  await tick();

  expect(dispatchedBy).toEqual([job.id]);
}, 60_000);
