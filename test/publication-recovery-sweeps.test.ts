import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  getRun,
  getWorkItem,
  listJobs,
  PUBLICATION_RECOVERY_JOB,
  pgSchema,
  requeueOrphanedWorkSteps,
} from "../src/db";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import { JOB_LEASE_MS, MINUTE, ORPHAN_GRACE_MS, World } from "./workflow-world";

const { job: jobRow, runnerWork } = pgSchema;
const worlds: World[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

async function lostRun(sealed: boolean) {
  const w = await World.seeded(["running_leased"]);
  worlds.push(w);
  const itemId = "running_leased";
  const runId = (await getWorkItem(w.db, itemId))!.currentRunId!;
  if (sealed)
    await w.db.transaction(function* (q) {
      yield* q.exec(q.orm.execute(sql`SET LOCAL session_replication_role = replica`));
      yield* q.exec(
        q.orm.insert(q.t.runBundle).values({
          id: `bundle-${runId}`,
          workspaceId: "workspace",
          repository: "owner/repo",
          runId,
          itemId,
          commandId: `command-${runId}-1`,
          generation: 1,
          kind: "candidate",
          sequence: 0,
          status: "ready",
          reservedAt: w.now,
          baseSha: "base",
          candidateSha: "c".repeat(40),
          outcome: { stopReason: "end_turn" },
          createdAt: w.now,
          readyAt: w.now,
        }),
      );
    });
  await w.crash();
  w.advance(MINUTE + RUNNER_LEASE_GRACE_MS + JOB_LEASE_MS + 1);
  const recoveryKey = `${PUBLICATION_RECOVERY_JOB}:${runId}:1`;
  const jobs = async (queue: string) => (await listJobs(w.db)).filter((job) => job.queue === queue);
  const work = async () =>
    (await w.db.orm.select().from(runnerWork).where(eq(runnerWork.runId, runId)))[0];
  const setRecovery = (status: "running" | "done" | "dead") =>
    w.db.orm.update(jobRow).set({ status }).where(eq(jobRow.jobKey, recoveryKey));
  return { w, itemId, runId, recoveryKey, jobs, work, setRecovery };
}

test("a sealed run whose runner and worker are gone gets one recovery and stays open", async () => {
  const r = await lostRun(true);
  await r.w.sweep();
  await r.w.sweep();
  const recoveries = await r.jobs(PUBLICATION_RECOVERY_JOB);
  expect(recoveries.map((job) => [job.jobKey, job.status])).toEqual([[r.recoveryKey, "pending"]]);
  expect((await getRun(r.w.db, r.runId))?.status).toBe("active");
  expect(await r.work()).toMatchObject({ endedAt: null, lostAt: r.w.now });
  expect((await getWorkItem(r.w.db, r.itemId))?.state).toBe("running");
  expect(await r.jobs(JOB_KIND.resume)).toEqual([]);

  r.w.advance(ORPHAN_GRACE_MS + 1);
  await r.setRecovery("running");
  await r.w.sweep();
  expect((await getWorkItem(r.w.db, r.itemId))?.state).toBe("running");
  expect(await r.jobs(JOB_KIND.resume)).toEqual([]);
  expect(await r.jobs(PUBLICATION_RECOVERY_JOB)).toHaveLength(1);
});

test("without a sealed receipt lease expiry closes the run and queues the turn again", async () => {
  const r = await lostRun(false);
  await r.w.sweep();
  expect(await r.jobs(PUBLICATION_RECOVERY_JOB)).toEqual([]);
  expect((await getRun(r.w.db, r.runId))?.status).toBe("lost");
  expect((await r.work())?.endedAt).toBe(r.w.now);
  expect((await getWorkItem(r.w.db, r.itemId))?.state).toBe("recovering");
  expect((await r.jobs(JOB_KIND.resume)).map((job) => job.payload)).toEqual([
    expect.objectContaining({ itemId: r.itemId, reason: "transient_failure", retry: 1 }),
  ]);
});

test("a recovery that died after its retries lets lease expiry end the work once", async () => {
  const r = await lostRun(true);
  await r.w.sweep();
  expect((await getWorkItem(r.w.db, r.itemId))?.state).toBe("running");
  await r.setRecovery("dead");
  await r.w.sweep();
  await r.w.sweep();
  expect((await getRun(r.w.db, r.runId))?.status).toBe("lost");
  expect((await r.work())?.endedAt).toBe(r.w.now);
  expect((await getWorkItem(r.w.db, r.itemId))?.state).toBe("recovering");
  expect(await r.jobs(PUBLICATION_RECOVERY_JOB)).toHaveLength(1);
  expect((await r.jobs(JOB_KIND.resume)).map((job) => job.payload)).toEqual([
    expect.objectContaining({ itemId: r.itemId, reason: "transient_failure", retry: 1 }),
  ]);
});

test("the orphan sweep waits for a pending or running recovery and requeues once it is done", async () => {
  const w = await World.seeded(["running"]);
  worlds.push(w);
  const itemId = "running";
  const runId = (await getWorkItem(w.db, itemId))!.currentRunId!;
  await w.db.orm
    .update(jobRow)
    .set({ status: "done", finishedAt: w.now, lockedBy: null, lockedUntil: null })
    .where(eq(jobRow.queue, JOB_KIND.start));
  const recoveryKey = `${PUBLICATION_RECOVERY_JOB}:${runId}:1`;
  await enqueueJob(w.db, {
    queue: PUBLICATION_RECOVERY_JOB,
    jobKey: recoveryKey,
    payload: { receiptId: "bundle" },
    now: w.now,
  });
  await enqueueJob(w.db, {
    queue: PUBLICATION_RECOVERY_JOB,
    jobKey: `${PUBLICATION_RECOVERY_JOB}:other-run:1`,
    payload: { receiptId: "other" },
    now: w.now,
  });
  w.advance(ORPHAN_GRACE_MS + 1);
  const sweep = () => w.db.run((q) => requeueOrphanedWorkSteps(q, w.now));
  const setRecovery = (status: "running" | "done") =>
    w.db.orm.update(jobRow).set({ status }).where(eq(jobRow.jobKey, recoveryKey));

  expect((await sweep()).ids).toEqual([]);
  await setRecovery("running");
  expect((await sweep()).ids).toEqual([]);
  await setRecovery("done");
  expect((await sweep()).ids).toEqual([itemId]);
  const resumes = (await listJobs(w.db)).filter((job) => job.queue === JOB_KIND.resume);
  expect(resumes.map((job) => job.payload)).toEqual([
    expect.objectContaining({ itemId, runId, reason: "orphaned" }),
  ]);
});
