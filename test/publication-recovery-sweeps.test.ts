import { afterEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  getRun,
  getWorkItem,
  listJobs,
  pgSchema,
  PUBLICATION_RECOVERY_JOB,
  requeueOrphanedWorkSteps,
  type Db,
} from "../src/db";
import { JOB_LEASE_MS, leaseRunnerWork, MINUTE, SETTLE_MS, World } from "./workflow-world";

const { job, runBundle, runnerWork, workItemEvent } = pgSchema;
const ID = "running";
const worlds: World[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

async function lostRun(sealed: boolean) {
  const w = await World.seeded(["running"]);
  worlds.push(w);
  const runId = (await getWorkItem(w.db, ID))!.currentRunId!;
  await leaseRunnerWork(w.db, runId, w.now);
  if (sealed) await sealCandidate(w.db, runId, w.now);
  w.advance(JOB_LEASE_MS + MINUTE + SETTLE_MS);
  return { w, runId };
}

async function sealCandidate(db: Db, runId: string, now: number) {
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.execute(sql`SET LOCAL session_replication_role = replica`));
    yield* q.exec(
      q.orm.insert(runBundle).values({
        ...{ id: `bundle-${runId}`, workspaceId: "workspace", repository: "owner/repo", runId },
        ...{ itemId: ID, commandId: `command-${runId}-1`, generation: 1, kind: "candidate" },
        ...{ sequence: 0, status: "ready", reservedAt: now, createdAt: now, readyAt: now },
        ...{ baseSha: "base", candidateSha: "head", outcome: { stopReason: "end_turn" } },
      }),
    );
  });
}

async function recoveryJob(db: Db, runId: string, status: string, now: number) {
  const jobKey = `${PUBLICATION_RECOVERY_JOB}:${runId}:1`;
  const id = await enqueueJob(db, {
    queue: PUBLICATION_RECOVERY_JOB,
    jobKey,
    payload: { receiptId: `bundle-${runId}` },
    now,
  });
  await setJob(db, id, status, now);
  return id;
}

async function setJob(db: Db, id: number, status: string, now: number) {
  const finishedAt = status === "pending" || status === "running" ? null : now;
  await db.orm.update(job).set({ status, finishedAt }).where(eq(job.id, id));
}

const recoveries = async (db: Db) =>
  (await listJobs(db)).filter((row) => row.queue === PUBLICATION_RECOVERY_JOB);

const leaseExpiries = async (db: Db) =>
  db.orm
    .select({ id: workItemEvent.id })
    .from(workItemEvent)
    .where(and(eq(workItemEvent.itemId, ID), eq(workItemEvent.event, "lease_expired")));

const openWork = async (db: Db, runId: string) =>
  (await db.orm.select().from(runnerWork).where(eq(runnerWork.runId, runId)))[0]!;

test("lease expiry with a sealed candidate schedules one publication recovery and keeps the run", async () => {
  const { w, runId } = await lostRun(true);
  await w.sweep();
  await w.sweep();
  expect(await recoveries(w.db)).toHaveLength(1);
  expect((await recoveries(w.db))[0]).toMatchObject({
    jobKey: `${PUBLICATION_RECOVERY_JOB}:${runId}:1`,
    status: "pending",
  });
  expect((await getRun(w.db, runId))?.status).toBe("active");
  expect((await getWorkItem(w.db, ID))?.state).toBe("running");
  const work = await openWork(w.db, runId);
  expect(work.endedAt).toBeNull();
  expect(work.lostAt).not.toBeNull();
  expect(await leaseExpiries(w.db)).toHaveLength(0);
});

test("lease expiry without a sealed candidate ends the work as before", async () => {
  const { w, runId } = await lostRun(false);
  await w.sweep();
  expect(await recoveries(w.db)).toHaveLength(0);
  expect((await getRun(w.db, runId))?.status).toBe("lost");
  expect((await openWork(w.db, runId)).endedAt).not.toBeNull();
  expect(await leaseExpiries(w.db)).toHaveLength(1);
});

test("lease expiry ends the work once a dead recovery no longer stands", async () => {
  const { w, runId } = await lostRun(true);
  await w.sweep();
  const [standing] = await recoveries(w.db);
  expect(standing?.status).toBe("pending");
  expect((await getRun(w.db, runId))?.status).toBe("active");
  expect(await leaseExpiries(w.db)).toHaveLength(0);
  await setJob(w.db, standing!.id, "dead", w.now);
  await w.settle();
  expect((await recoveries(w.db)).map((row) => [row.id, row.status])).toEqual([
    [standing!.id, "dead"],
  ]);
  expect((await getRun(w.db, runId))?.status).toBe("lost");
  expect((await openWork(w.db, runId)).endedAt).not.toBeNull();
  expect(await leaseExpiries(w.db)).toHaveLength(1);
  const resumes = (await listJobs(w.db)).filter((row) => row.queue === JOB_KIND.resume);
  expect(resumes).toHaveLength(1);
});

test.each(["done", "dead"])(
  "the orphan sweep waits for a standing recovery and requeues once it is %s",
  async (finished) => {
    const { w, runId } = await lostRun(true);
    const start = (await listJobs(w.db)).find((row) => row.queue === JOB_KIND.start)!;
    await setJob(w.db, start.id, "done", w.now - SETTLE_MS);
    const recovery = await recoveryJob(w.db, runId, "pending", w.now);
    const sweep = () => w.db.run((q) => requeueOrphanedWorkSteps(q, w.now));
    expect((await sweep()).ids).toEqual([]);
    await setJob(w.db, recovery, "running", w.now);
    expect((await sweep()).ids).toEqual([]);
    await setJob(w.db, recovery, finished, w.now);
    expect((await sweep()).ids).toEqual([ID]);
    expect((await sweep()).ids).toEqual([]);
  },
);
