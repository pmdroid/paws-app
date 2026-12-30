import { workspaceWithRunners } from "./runner-slot-fixture";
import { registerRecoveryJobs, registerScheduler } from "../src/scheduler";
import { deadlineClock } from "./deadline-clock";
import { waitFor } from "./wait-for";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import { sweepLiveness } from "../src/liveness";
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
  listWaitsSteps,
  pgSchema,
  releaseStrandedQueuedRunsSteps,
  requeueOrphanedWork,
  requeueUnplacedRunsSteps,
  setCurrentRun,
  setJournalSink,
  syncSteps,
  JobLoop,
  type Db,
  type Q,
  type Steps,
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
    const { pair, queue, pass } = await workspaceWithRunners(db);
    await pair("only", 1, null);
    for (const id of ["bad", "good"]) await queue(id);
    await failWrites(db, "AFTER INSERT ON scheduler_admission", "WHEN (NEW.item_id = 'bad')");
    try {
      expect(await pass()).toEqual(["good"]);
    } finally {
      await allowWrites(db);
    }
    expect(
      lines.filter((line) => line.includes("bad") && line.includes("injected write failure")),
    ).toHaveLength(1);
    expect((await listJobs(db)).map((job) => job.payload)).toMatchObject([{ itemId: "good" }]);
    await pair("spare", 1, null);
    expect(await pass()).toEqual(["bad"]);
  } finally {
    restore();
    await close();
  }
});

test.each(["runner.leases", "work.recovery"])(
  "%s wakes admission as soon as it commits and recurs every thirty seconds",
  async (queue) => {
    const { db, close } = await tempStore();
    const timer = deadlineClock(600_000);
    timer.advance(now - timer.clock.now());
    const jobs = new JobLoop(db, timer.clock);
    try {
      const recovered = await candidate(
        db,
        queue === "runner.leases" ? "lease" : "stranded",
        "old",
      );
      await insertQueuedItem(db, { id: "new", now: 2 });
      const starts: Promise<string[]>[] = [];
      await registerRecoveryJobs(jobs, () => {
        starts.push(workspaceDispatchPg(db, { now }));
      });
      expect((await jobs.tick([queue]))?.queue).toBe(queue);
      expect(await recovered()).toBe(true);
      expect(starts).toHaveLength(1);
      expect(await starts[0]).toContain("new");
      timer.advance(29_999);
      expect(await jobs.tick([queue])).toBeNull();
      timer.advance(1);
      expect((await jobs.tick([queue]))?.queue).toBe(queue);
      expect(starts).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

test.each([
  ["runner.leases", true],
  ["work.recovery", true],
  ["runner.leases", false],
  ["work.recovery", false],
] as const)("%s does not block admission or the other job (hung=%s)", async (queue, hung) => {
  const { db, close } = await tempStore();
  const timer = deadlineClock(600_000);
  timer.advance(now - timer.clock.now());
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<boolean>();
  const released = Promise.withResolvers<void>();
  const leases = queue === "runner.leases";
  let pause = true;
  const wrapper: Db = {
    ...db,
    run: <T>(body: (q: Q) => Steps<T>) =>
      db.run((q) =>
        body({
          ...q,
          *all<R>(query: PromiseLike<R[]>): Steps<R[]> {
            const rows = yield* q.all(query);
            if (
              pause &&
              rows.some(
                (row) =>
                  typeof row === "object" && row !== null && "id" in row && row.id === "stalled",
              )
            ) {
              pause = false;
              started.resolve(true);
              yield* q.exec(gate.promise);
              released.resolve();
            }
            return rows;
          },
        }),
      ),
  };
  const jobs = new JobLoop(wrapper, timer.clock, { concurrency: 2 });
  try {
    const recovered = await candidate(db, leases ? "lease" : "orphan", "stalled");
    const healthy = await candidate(db, leases ? "orphan" : "lease", "healthy");
    await insertQueuedItem(db, { id: "queued", now: 2 });
    const admitted: string[] = [];
    await registerRecoveryJobs(jobs, () => {});
    await registerScheduler(
      jobs,
      async (signal) => {
        admitted.push(...(await workspaceDispatchPg(wrapper, { signal, now })));
      },
      now,
    );
    const tick = jobs.tick([queue]);
    expect(await Promise.race([started.promise, tick.then(() => false)])).toBe(true);
    await jobs.tick([leases ? "work.recovery" : "runner.leases"]);
    expect(await healthy()).toBe(true);
    await jobs.tick(["scheduler.tick"]);
    expect(admitted).toEqual(leases ? ["healthy", "queued"] : ["queued"]);
    timer.advance(599_999);
    expect(await recovered()).toBe(false);
    if (hung) timer.advance(1);
    else gate.resolve();
    await tick;
    gate.resolve();
    await released.promise;
    expect(await recovered()).toBe(!hung);
    const job = (await listJobs(db)).find((row) => row.queue === queue)!;
    if (hung) {
      expect(job.lastError).toContain("600000 ms");
      timer.advance(job.runAt - timer.clock.now());
      await jobs.tick([queue]);
      await waitFor(() => recovered());
    } else expect(job.fireCount).toBe(1);
  } finally {
    gate.resolve();
    await close();
  }
});

test("a failed preflight takes no slot and does not prevent waiting notifications", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    for (const id of ["bad", "good", "waiting"]) await insertQueuedItem(db, { id, now: 1 });
    const notified: string[] = [];
    const result = await workspaceDispatchPg(db, {
      now,
      ownerCap: 1,
      ownerHasRunner: (_: Q, id: string) =>
        syncSteps(() => {
          if (id === "bad") throw new Error("broken preflight");
          return true;
        }),
      onWaiting: (ids: readonly string[]) => notified.push(...ids),
    });
    expect(result).toEqual(["good"]);
    expect(notified).toEqual(["waiting"]);
    const deadline = 1 + 24 * 3_600_000;
    const read = () => db.run((q) => listWaitsSteps(q, ["bad"])).then(([wait]) => wait);
    const wait = await read();
    expect(wait).toMatchObject({
      reason: "admission_failed",
      deadlineAt: deadline,
      atDeadline: "ask",
    });
    expect(wait?.line).not.toContain("broken preflight");
    await sweepLiveness(db, deadline - 1, { pickup: ["queued"] });
    expect((await read())?.questionId).toBeNull();
    await sweepLiveness(db, deadline, { pickup: ["queued"] });
    expect((await read())?.questionId).toBeString();
    expect((await getWorkItem(db, "bad"))?.state).toBe("queued");
    expect(
      lines.filter((line) => line.includes("bad") && line.includes("broken preflight")),
    ).toHaveLength(1);
  } finally {
    restore();
    await close();
  }
});
