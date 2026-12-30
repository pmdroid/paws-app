import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  closeExpiredRunnerLeases,
  enqueueJob,
  getRun,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listJobs,
  pgSchema,
  releaseStrandedQueuedRunsSteps,
  requeueOrphanedWork,
  requeueUnplacedRunsSteps,
  setCurrentRun,
  setJournalSink,
  type Db,
} from "../src/db";
import { workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";
import { allowWrites, failWrites, leaseRunnerWork } from "./workflow-world";

const now = 1_000_000;
async function candidate(db: Db, kind: string, id: string) {
  await insertQueuedItem(db, { id, now: 1 });
  if (kind === "lease") {
    const { run } = await beginImplementRun(db, id, 1);
    await leaseRunnerWork(db, run.id, 1);
    return async () => (await getRun(db, run.id))?.status === "lost";
  }
  if (kind === "stranded") {
    const run = await insertRun(db, { itemId: id, now: 1 });
    await setCurrentRun(db, id, run.id);
    return async () => (await getRun(db, run.id))?.status === "lost";
  }
  await applyWorkItemEvent(db, id, "dispatched", { now: 1 });
  const job = await enqueueJob(db, { queue: JOB_KIND.start, payload: { itemId: id }, now: 1 });
  if (kind === "orphan") {
    await db.orm
      .update(pgSchema.job)
      .set({ status: "done", finishedAt: 1 })
      .where(eq(pgSchema.job.id, job));
    return async () =>
      (await listJobs(db)).some(
        (entry) =>
          entry.queue === JOB_KIND.resume && (entry.payload as { itemId: string }).itemId === id,
      );
  }
  return async () => (await getWorkItem(db, id))?.state !== "running";
}

test.each([
  ["lease", "AFTER UPDATE ON run", "NEW.item_id", (db: Db) => closeExpiredRunnerLeases(db, now)],
  [
    "orphan",
    "AFTER INSERT ON job",
    "NEW.payload->>'itemId'",
    (db: Db) => requeueOrphanedWork(db, now),
  ],
  [
    "unplaced",
    "AFTER INSERT ON work_item_event",
    "NEW.item_id",
    (db: Db) => db.run((q) => requeueUnplacedRunsSteps(q, now)),
  ],
  [
    "stranded",
    "AFTER UPDATE ON run",
    "NEW.item_id",
    (db: Db) => db.run((q) => releaseStrandedQueuedRunsSteps(q, now)),
  ],
] as const)(
  "%s recovery rolls back only the failed item and retries it",
  async (kind, point, field, repair) => {
    const { db, close } = await tempStore();
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      const failed = await candidate(db, kind, "bad");
      const healthy = await candidate(db, kind, "good");
      await failWrites(db, point, `WHEN (${field} = 'bad')`);
      try {
        await repair(db);
      } finally {
        await allowWrites(db);
      }
      expect(await healthy()).toBe(true);
      expect(await failed()).toBe(false);
      expect(
        lines.filter((line) => line.includes("bad") && line.includes("injected write failure")),
      ).toHaveLength(1);
      await Promise.all([repair(db), repair(db)]);
      expect(await failed()).toBe(true);
      const resumes = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
      expect(resumes.length).toBeLessThanOrEqual(2);
    } finally {
      restore();
      await close();
    }
  },
);

test("a start that fails after its reservation leaves the slot for the next item", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    for (const id of ["bad", "good"]) await insertQueuedItem(db, { id, now: 1 });
    await failWrites(db, "AFTER INSERT ON scheduler_admission", "WHEN (NEW.item_id = 'bad')");
    try {
      expect(await workspaceDispatchPg(db, { now })).toEqual(["good"]);
    } finally {
      await allowWrites(db);
    }
    expect(
      lines.filter((line) => line.includes("bad") && line.includes("injected write failure")),
    ).toHaveLength(1);
    expect((await listJobs(db)).map((job) => job.payload)).toEqual([{ itemId: "good" }]);
    expect(await workspaceDispatchPg(db, { now })).toEqual(["bad"]);
  } finally {
    restore();
    await close();
  }
});
