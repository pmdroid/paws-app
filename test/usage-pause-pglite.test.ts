import { expect, onTestFinished, test } from "bun:test";
import { leaseRunnerWork } from "./workflow-world";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { FakeClock, JOB_KIND } from "../src/core";
import { sweepLiveness } from "../src/liveness";
import {
  applyWorkItemEvent,
  beginImplementRun,
  claimNextJob,
  closeExpiredRunnerLeases,
  recoverOnStartup,
  requeueUnplacedRunsSteps,
  getWorkItem,
  endUsagePause,
  enqueueJob,
  getJob,
  insertQueuedItem,
  insertRun,
  listJobs,
  listWaitsSteps,
  resumeUsagePauseNow,
  setCurrentRun,
  startUsagePause,
  usagePause,
} from "../src/db";

const minute = 60_000;

async function setup() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const clock = new FakeClock(Date.now() + 1000);
  const { id } = await insertQueuedItem(db, { now: clock.now() });
  const { run } = await beginImplementRun(db, id, clock.now());
  const pause = (resumeAt: number, runId = run.id) =>
    startUsagePause(
      db,
      {
        itemId: id,
        runId,
        agent: "codex",
        runnerId: null,
        pausedAt: clock.now(),
        resetsAt: resumeAt - minute,
        resumeAt,
      },
      clock.mono(),
    );
  const sweep = () => sweepLiveness(db, clock.now(), { pickup: ["running", "recovering"] });
  const waits = () => db.run((q) => listWaitsSteps(q, [id]));
  const resumes = async () => (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
  return { db, clock, id, runId: run.id, pause, sweep, waits, resumes };
}

test.each(["running", "recovering"])(
  "a %s usage pause survives startup cleanup and releases lost work once at the replacement deadline",
  async (state) => {
    const { db, clock, id, runId, pause, sweep, waits, resumes } = await setup();
    if (state === "recovering")
      await applyWorkItemEvent(db, id, "lease_expired", { now: clock.now() });
    const first = clock.now() + 20 * minute;
    await pause(first);
    clock.advance(minute);
    const resumeAt = first + 10 * minute;
    await pause(resumeAt);
    await seed(db, (q) => q.orm.delete(q.t.usagePause));
    expect(await usagePause(db, runId)).toBeNull();
    expect(await recoverOnStartup(db, clock.now())).toEqual([]);
    expect(await waits()).toMatchObject([
      {
        reason: "usage_pause",
        detail: { runId },
        deadlineAt: resumeAt,
        lookAt: resumeAt,
        atDeadline: "retry",
      },
    ]);
    clock.advance(first - clock.now());
    await sweep();
    clock.advance(resumeAt - clock.now() - 1);
    await sweep();
    expect(await resumes()).toEqual([]);
    clock.advance(1);
    await Promise.all([sweep(), sweep()]);
    expect(await resumes()).toHaveLength(1);
    expect(await waits()).toEqual([]);
  },
);

test("a healthy run keeps its lease before and after the usage deadline", async () => {
  const { db, clock, id, pause, sweep, waits, resumes } = await setup();
  const jobId = await enqueueJob(db, {
    queue: JOB_KIND.resume,
    payload: { itemId: id },
    now: clock.now(),
  });
  await claimNextJob(db, {
    ...{ now: clock.now(), leaseMs: 60 * minute },
    queues: [JOB_KIND.resume],
  });
  await pause(clock.now() + 20 * minute);
  clock.advance(20 * minute - 1);
  await sweep();
  expect(await waits()).toHaveLength(1);
  clock.advance(1);
  await sweep();
  expect(await waits()).toEqual([]);
  expect(await resumes()).toHaveLength(1);
  expect((await getJob(db, jobId))?.status).toBe("running");
});

test.each(["end", "resume now"])("%s releases the current usage wait early", async (action) => {
  const { db, clock, runId, pause, waits } = await setup();
  await pause(clock.now() + 20 * minute);
  expect(await waits()).toHaveLength(1);
  clock.advance(minute);
  if (action === "end") {
    await endUsagePause(db, runId, clock.mono(), clock.now());
    expect(await usagePause(db, runId)).toBeNull();
  } else {
    expect(await resumeUsagePauseNow(db, runId, clock.now())).toBe(true);
    expect((await usagePause(db, runId))?.resumeAt).toBe(clock.now());
  }
  expect(await waits()).toEqual([]);
});

test("late writes from an old run cannot release or replace a newer usage wait", async () => {
  const { db, clock, id, runId, pause, waits } = await setup();
  const first = clock.now() + 20 * minute;
  await pause(first);
  clock.advance(minute);
  const next = await insertRun(db, { itemId: id, now: clock.now() });
  await setCurrentRun(db, id, next.id);
  await pause(first + minute, next.id);
  await pause(first);
  expect(await resumeUsagePauseNow(db, runId, clock.now())).toBe(false);
  await endUsagePause(db, runId, clock.mono(), clock.now());
  expect(await waits()).toMatchObject([{ detail: { runId: next.id }, deadlineAt: first + minute }]);
});

test.each(["expired lease", "unplaced"] as const)(
  "the %s repair leaves a usage pause alone",
  async (kind) => {
    const { db, clock, id, runId, pause, waits } = await setup();
    if (kind === "expired lease") await leaseRunnerWork(db, runId, clock.now(), minute);
    else
      await enqueueJob(db, {
        queue: JOB_KIND.resume,
        payload: { itemId: id, runId },
        now: clock.now(),
      });
    const retry = clock.now() + 20 * minute;
    await pause(retry);
    clock.advance(20 * minute - 1);
    const repair = async () =>
      kind === "expired lease"
        ? closeExpiredRunnerLeases(db, clock.now())
        : (await db.run((q) => requeueUnplacedRunsSteps(q, clock.now()))).ids;
    expect(await repair()).toEqual([]);
    expect((await getWorkItem(db, id))?.state).toBe("running");
    expect(await waits()).toMatchObject([{ reason: "usage_pause", deadlineAt: retry }]);
    clock.advance(1);
    expect(await repair()).toHaveLength(1);
  },
);
