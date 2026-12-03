import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { runAgent, type RunAgentResult } from "../src/acp";
import { JOB_KIND, type Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listItemHolds,
  listJobs,
  listWorkItems,
  wakeRunnerSlotWaitsSteps,
  type Db,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { cloneRunner } from "./helpers";
import { tempStore } from "./pglite";
import { workspaceWithRunners, REPOSITORY } from "./runner-slot-fixture";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const exec = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(slots: number, issues: number) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-start-slot-"));
  const bare = path.join(root, "origin.git");
  const source = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, source]);
  for (const [key, value] of [
    ["user.email", "paws-test@example.com"],
    ["user.name", "Paws Test"],
    ["commit.gpgsign", "false"],
  ])
    await exec("git", ["-C", source, "config", key!, value!]);
  await writeFile(path.join(source, "README.md"), "acme\n");
  await exec("git", ["-C", source, "add", "."]);
  await exec("git", ["-C", source, "commit", "-m", "init"]);
  await exec("git", ["-C", source, "push", "origin", "HEAD:main"]);
  const pawsRoot = path.join(root, "paws");
  await mkdir(pawsRoot, { recursive: true });
  const { db, close } = await tempStore();
  const { pair, workspace } = await workspaceWithRunners(db);
  const runnerId = await pair("agentbox", slots, null);
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock, { concurrency: 4, pollMs: 5 });
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker(
    Array.from({ length: issues }, (_, index) => ({
      linearIssueId: `issue-${index}`,
      identifier: `ENG-${index + 1}`,
      title: `Task ${index + 1}`,
      description: null,
      subIssues: [],
    })),
  );
  const [owner, repo] = REPOSITORY.split("/") as [string, string];
  const occupy = (runId: string, commandId: string) =>
    seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId,
        leaseUntil: Date.now() + 3_600_000,
      }),
    );
  const states: string[][] = [];
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const agent = cloneRunner({ owner, repo }, async (options): Promise<RunAgentResult> => {
    const items = await listWorkItems(db);
    const item = items.find((row) => row.currentRunId === options.runId)!;
    states.push([item.state, ...items.filter((row) => row.state === "running").map((r) => r.id)]);
    await occupy(options.runId, `run-${options.runId}`);
    await released;
    throw new Error("the fake runner stops after the dispatch");
  });
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    tracker,
    repositories: [{ owner, repo, remoteUrl: bare }],
    launch: () => ({ command: "false", args: [], env: process.env }),
    journal: () => {},
    remoteExecution: { agentForItem: () => agent, agentForSession: () => runAgent },
  });
  const controller = new AbortController();
  let loop: Promise<void> | undefined;
  const run = () => {
    loop = jobs.run(controller.signal, (ms) => Bun.sleep(ms));
  };
  cleanups.push(async () => {
    release();
    controller.abort();
    await loop;
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await rm(root, { recursive: true, force: true });
  });
  for (let index = 0; index < issues; index++)
    await orchestrator.onLinearEvent({
      dedupeKey: `created:${index}`,
      deliveryId: null,
      source: "webhook",
      action: "created",
      sessionId: `session-${index}`,
      issueId: `issue-${index}`,
      activityId: null,
      actorId: null,
      body: null,
      signal: null,
      updatedAtMs: Date.now(),
      payload: "{}",
    });
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
  const pass = () => dispatch(db, { now: Date.now(), admission: workspaceAdmission(db) });
  return { db, jobs, runnerId, occupy, states, run, pass };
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
  const { db, jobs, runnerId, occupy, states, run, pass } = await fixture(1, 1);
  const item = (await listWorkItems(db))[0]!;
  const other = await insertQueuedItem(db, { id: "other", now: Date.now() });
  const otherRun = await insertRun(db, { itemId: other.id, now: Date.now(), status: "active" });
  await occupy(otherRun.id, "other");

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
    blockers: ["waiting for a free slot on agentbox"],
  });
  expect(states).toEqual([]);

  await seed(
    db,
    (q) =>
      q.orm.update(q.t.runnerWork).set({ endedAt: Date.now(), teardownConfirmedAt: Date.now() }),
    (q) => q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, otherRun.id)),
  );
  await db.transaction((q) => wakeRunnerSlotWaitsSteps(q, runnerId, Date.now()));
  run();
  await waitFor(
    async () => {
      await pass();
      return states.length === 1;
    },
    {
      timeoutMs: 20_000,
      observe: async () => JSON.stringify([await listJobs(db), await getWorkItem(db, item.id)]),
    },
  );

  expect(states[0]![0]).toBe("running");
  expect((await dispatchedEvents(db, item.id)).map((row) => row.event)).toContain("dispatched");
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
  expect(Math.max(...states.map((entry) => entry.length - 1))).toBeLessThanOrEqual(2);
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
