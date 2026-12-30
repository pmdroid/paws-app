import { sweepLiveness } from "../liveness";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  claimRun,
  registerInstance,
  takeOverGoneRuns,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  markRun,
  requeueOrphanedWork,
  type Db,
} from "./index";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const MINUTE = 60_000;
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function finishJob(db: Db, id: number, finishedAt: number) {
  return seed(db, (q) =>
    q.orm.update(q.t.job).set({ status: "done", finishedAt }).where(eq(q.t.job.id, id)),
  );
}

async function runningWithoutRun() {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, { id: "item", sessionKey: "ses", now: 1 });
  const { run } = await beginImplementRun(db, "item", 1);
  await markRun(db, run.id, "ended", 1_000);
  const job = await enqueueJob(db, {
    queue: JOB_KIND.resume,
    payload: { itemId: "item" },
    now: 1_000,
  });
  await finishJob(db, job, 1_000);
  return { db, runId: run.id };
}

const runless = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.jobKey?.startsWith("runless:item:"));

test("a running item without an active run gets one fresh run from the sweep after 10 minutes", async () => {
  const { db, runId } = await runningWithoutRun();
  expect(await requeueOrphanedWork(db, 1_000 + 9 * MINUTE)).toEqual([]);
  expect(await runless(db)).toEqual([]);
  expect(await requeueOrphanedWork(db, 1_001 + 10 * MINUTE)).toEqual(["item"]);
  const [job] = await runless(db);
  expect(job).toMatchObject({
    queue: JOB_KIND.resume,
    status: "pending",
    payload: { itemId: "item", runId, freshRun: true, reason: "orphaned" },
  });
  expect(await requeueOrphanedWork(db, 1_001 + 20 * MINUTE)).toEqual([]);
  expect(await runless(db)).toHaveLength(1);
});

test("a second runless breach within the hour asks instead of restarting", async () => {
  const { db } = await runningWithoutRun();
  expect(await requeueOrphanedWork(db, 1_001 + 10 * MINUTE)).toEqual(["item"]);
  await finishJob(db, (await runless(db))[0]!.id, 1_001 + 10 * MINUTE);
  expect(await requeueOrphanedWork(db, 1_002 + 20 * MINUTE)).toEqual([]);
  expect(await runless(db)).toHaveLength(1);
  expect((await getWorkItem(db, "item"))?.state).toBe("recovering");
  expect(
    (await listJobs(db)).find((job) => job.queue === "item.ask" && job.status === "pending")
      ?.payload,
  ).toMatchObject({ itemId: "item", reason: "restart" });
});

test("the sweep leaves a runless item alone while a start for it is pending", async () => {
  const { db } = await runningWithoutRun();
  await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: "item" }, now: 2_000 });
  expect(await requeueOrphanedWork(db, 1_001 + 30 * MINUTE)).toEqual([]);
  expect(await runless(db)).toEqual([]);
});

async function checking() {
  const { db, close } = await tempStore();
  open.push(close);
  const clock = new FakeClock(500_000);
  const { id } = await insertQueuedItem(db, { id: "checking", now: clock.now() });
  const { run } = await beginImplementRun(db, id, clock.now());
  await applyWorkItemEvent(db, id, "turn_ended", { now: clock.now() });
  return { db, clock, id, run };
}

test("the first check with no finished job gets a five-minute grace period", async () => {
  const { db, clock, id } = await checking();
  clock.advance(5 * MINUTE - 1);
  expect(await requeueOrphanedWork(db, clock.now())).toEqual([]);
  clock.advance(2);
  expect(await requeueOrphanedWork(db, clock.now())).toEqual([id]);
  expect(await requeueOrphanedWork(db, clock.now())).toEqual([]);
});

for (const current of [true, false]) {
  test(`an older parked check protects only its current run (same run ${current})`, async () => {
    const { db, clock, id, run } = await checking();
    const finished = await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: id },
      now: clock.now(),
    });
    await finishJob(db, finished, clock.now());
    await enqueueJob(db, {
      queue: JOB_KIND.reverify,
      payload: { itemId: id, verificationWaitRunId: current ? run.id : "obsolete" },
      now: clock.now(),
    });
    await applyWorkItemEvent(db, id, "reverify_requested", { now: clock.now() });
    clock.advance(6 * MINUTE);
    expect(await requeueOrphanedWork(db, clock.now())).toEqual(current ? [] : [id]);
  });
}

for (const kind of ["gone", "live", "expired start", "expired reverify"]) {
  test(`recovery counts work that can still run (${kind})`, async () => {
    const { db, clock, id, run } = await checking();
    const worker = await registerInstance(db, {
      role: "worker",
      host: "other",
      version: null,
      now: clock.now(),
    });
    const owner = kind === "live" ? worker.id : "gone";
    await claimRun(db, run.id, owner);
    const job = await enqueueJob(db, {
      queue: kind === "expired reverify" ? JOB_KIND.reverify : JOB_KIND.start,
      payload: { itemId: id },
      now: clock.now(),
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.job)
        .set({
          status: "running",
          lockedBy: owner,
          lockedUntil: clock.now() + (kind.startsWith("expired") ? 1 : 10 * MINUTE),
        })
        .where(eq(q.t.job.id, job)),
    );
    if (kind === "gone" || kind === "live") {
      await takeOverGoneRuns(db, "new", clock.now());
      const jobs = await listJobs(db);
      expect(jobs.find((j) => j.id === job)?.status).toBe(
        kind === "live" ? "running" : "cancelled",
      );
      if (kind === "gone") {
        const pending = jobs.filter((j) => j.status === "pending");
        expect(pending).toHaveLength(1);
        await finishJob(db, pending[0]!.id, clock.now());
      }
    }
    clock.advance(6 * MINUTE);
    const picked = await requeueOrphanedWork(db, clock.now());
    expect(picked).toEqual(kind === "gone" || kind === "expired start" ? [id] : []);
  });
}

test.each([true, false])(
  "a leased reverify owns only its waiting run (same run %s)",
  async (same) => {
    const { db, clock, id, run } = await checking();
    const job = await enqueueJob(db, {
      queue: JOB_KIND.reverify,
      payload: { itemId: id, verificationWaitRunId: same ? run.id : "other" },
      now: clock.now(),
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.job)
        .set({ status: "running", lockedUntil: clock.now() + 20 * MINUTE, lockedBy: "worker" })
        .where(eq(q.t.job.id, job)),
    );
    await applyWorkItemEvent(db, id, "reverify_requested", { now: clock.now() });
    clock.advance(6 * MINUTE);
    const report = await sweepLiveness(db, clock.now(), { pickup: ["verifying"] });
    expect(report.items[0]?.driver).toBe(same ? "job" : "none");
    expect(
      (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify && j.status === "pending"),
    ).toHaveLength(same ? 0 : 1);
  },
);
