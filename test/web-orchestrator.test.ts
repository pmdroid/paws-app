import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertQueuedItem,
  jobRunAtByKeySteps,
  listJobs,
  type Db,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { registerScheduler } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

function orchestrate(db: Db, clock: FakeClock, executes?: boolean) {
  const jobs = new JobLoop(db, clock);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs,
    outbox: new OutboxDispatcher(db, clock, { claims: executes !== false }),
    pawsRoot: tempHome(),
    admission: workspaceAdmission(db),
    clock,
    ...(executes === undefined ? {} : { executes }),
  });
  return { jobs, orchestrator };
}

async function itemJobs(db: Db, itemId: string) {
  return (await listJobs(db)).filter(
    (job) => (job.payload as { itemId?: string } | null)?.itemId === itemId,
  );
}

test("a web orchestrator wakes the worker scheduler instead of admitting work itself", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000_000);
  try {
    await insertQueuedItem(db, { id: "acme-1", now: 1 });
    const web = orchestrate(db, clock, false);
    await registerScheduler(web.jobs, () => web.orchestrator.reconcileExecution(), clock.now());
    await seed(db, (q) =>
      q.orm
        .update(q.t.job)
        .set({ runAt: clock.now() + 30_000 })
        .where(eq(q.t.job.jobKey, JOB_KIND.schedulerTick)),
    );

    await web.orchestrator.reconcileExecution();
    web.orchestrator.requestExecution();

    expect(await db.run((q) => jobRunAtByKeySteps(q, JOB_KIND.schedulerTick))).toBe(clock.now());
    expect(await itemJobs(db, "acme-1")).toEqual([]);
    expect(await db.run((q) => q.all(q.orm.select().from(q.t.schedulerAdmission)))).toEqual([]);
    expect((await getWorkItem(db, "acme-1"))?.state).toBe("queued");
    await web.orchestrator.shutdown();

    const worker = orchestrate(db, clock);
    await worker.orchestrator.reconcileExecution();
    expect((await itemJobs(db, "acme-1")).map((job) => job.queue)).toEqual([JOB_KIND.start]);
    await worker.orchestrator.shutdown();
  } finally {
    await close();
  }
});
