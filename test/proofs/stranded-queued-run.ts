import { registerRecoveryJobs } from "../../src/scheduler";
import { eq } from "drizzle-orm";
import { FakeClock } from "../../src/core";
import * as data from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

const clock = new FakeClock(Date.now());

export default {
  covers: ["src/db/recovery.ts"],
  summary: "A queued delegation with a stranded run starts again without manual intervention.",
  clock,
  agent: widgetAgent,
  async run(proof) {
    await proof.start();
    await proof.dispatch();
    const db = proof.store;
    const [item] = await data.listWorkItems(db);
    const [admission] = await db.run(data.listSchedulerAdmissionsSteps);
    if (!item || !admission) throw new Error("The delegation was not admitted");
    const [latest] = await db.run((q) => data.listWorkItemEventRowsSteps(q, item.id, 1));
    if (!latest) throw new Error("The queued item has no start event");
    clock.advance(Math.max(0, latest.at - clock.now()));
    const run = await data.insertRun(db, { itemId: item.id, now: clock.now() });
    await db.transaction(function* (q) {
      yield* data.setCurrentRunSteps(q, item.id, run.id);
      yield* q.exec(
        q.orm.update(q.t.job).set({ status: "done" }).where(eq(q.t.job.id, admission.jobId)),
      );
    });

    clock.advance(120_000);
    const jobs = new data.JobLoop(db, clock);
    await registerRecoveryJobs(jobs, () => {});
    const first = await jobs.tick(["work.recovery"]);
    await proof.dispatch();
    const held = (await data.getRun(db, run.id))?.status;
    proof.expect(
      "the run stays active through the grace period",
      first !== null && held === "active",
      { held, job: first?.id },
    );

    clock.advance(1);
    await data.enqueueJob(db, { queue: "work.recovery", now: clock.now() });
    const second = await jobs.tick(["work.recovery"]);
    await proof.dispatch();
    const [next] = await db.run(data.listSchedulerAdmissionsSteps);
    const status = (await data.getRun(db, run.id))?.status;
    proof.expect(
      "recovery releases the stranded run and the next admission starts fresh",
      second !== null &&
        status === "lost" &&
        next?.status === "pending" &&
        next.jobId !== admission.jobId,
      { status, oldJob: admission.jobId, next },
    );
    if (status !== "lost") return;
    const started = await proof.waitFor("a fresh implement turn", () =>
      proof.launches.some(({ purpose }) => purpose === "implement"),
    );
    const currentRun = await proof.itemRunId();
    proof.expect(
      "the start uses a fresh run",
      started && currentRun !== null && currentRun !== run.id,
      { started, currentRun, oldRun: run.id },
    );
  },
} satisfies Proof;
