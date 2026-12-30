import { FakeClock } from "../src/core";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  JobLoop,
  enqueueJobSteps,
  getRun,
  holdForRunnerSetupSteps,
  insertRun,
  listSchedulerAdmissionsSteps,
  releaseRunnerSetupHoldSteps,
  saveSchedulerAdmissionSteps,
  setCurrentRun,
  takeRunnerSetupResumeSteps,
} from "../src/db";
import { dispatch, registerRecoveryJobs } from "../src/scheduler";
import { describePglite, insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";

const now = 121_000;

describePglite((open) => {
  test.each([
    ["pending start", "pending", "lost"],
    ["expired start lease", "running", "lost"],
    ["running reverify", "running", "active"],
    ["runner work", "done", "active"],
    ["runner command", "done", "active"],
    ["recent run", "done", "active"],
    ["recent event", "done", "active"],
    ["running item", "done", "active"],
    ["runner setup", "done", "lost"],
  ] as const)("%s after a scheduler pass", async (scenario, status, expected) => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      const run = await insertRun(db, {
        itemId: "item",
        now: scenario === "recent run" ? now - 1 : 0,
        status: scenario === "runner setup" ? "lost" : "active",
      });
      await setCurrentRun(db, "item", run.id);
      await db.transaction(function* (q) {
        const jobId = yield* enqueueJobSteps(q, {
          queue: scenario === "running reverify" ? "run.reverify" : "item.start",
          payload: { itemId: "item" },
          now: 0,
        });
        yield* q.exec(
          q.orm
            .update(q.t.job)
            .set({ status, lockedUntil: scenario === "expired start lease" ? now - 1 : null })
            .where(eq(q.t.job.id, jobId)),
        );
        yield* saveSchedulerAdmissionSteps(q, {
          itemId: "item",
          jobId,
          repositoryKey: "unbound",
          now: 0,
        });
      });
      const old = await db.run(listSchedulerAdmissionsSteps);
      if (scenario === "runner work")
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId: run.id,
            runnerId: "box",
            workspaceId: "ws",
            generation: 1,
            runnerFence: 0,
            commandId: "command",
            leaseUntil: now + 60_000,
          }),
        );
      if (scenario === "runner command")
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerCommand).values({
            id: "command",
            runId: run.id,
            runnerId: "box",
            kind: "run",
            envelope: {},
            expiresAt: now + 60_000,
          }),
        );
      if (scenario === "recent event")
        await seed(db, (q) =>
          q.orm.insert(q.t.workItemEvent).values({
            itemId: "item",
            version: 1,
            at: now - 1,
            fromState: "paused",
            toState: "queued",
            event: "resume",
          }),
        );
      if (scenario === "running item")
        await seed(db, (q) =>
          q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, "item")),
        );
      if (scenario === "runner setup") {
        await db.run((q) =>
          holdForRunnerSetupSteps(q, {
            itemId: "item",
            ownerUserId: null,
            reason: "no-runner",
            runId: run.id,
            now: 1,
          }),
        );
        expect(await db.run((q) => releaseRunnerSetupHoldSteps(q, "item", now))).toBe(true);
      }

      const jobs = new JobLoop(db, new FakeClock(now));
      let requested = 0;
      await registerRecoveryJobs(jobs, () => {
        requested++;
      });
      await jobs.tick(["work.recovery"]);
      expect(requested).toBe(expected === "lost" && scenario !== "runner setup" ? 1 : 0);
      const admitted = await dispatch(db, { now });
      expect(admitted).toEqual(expected === "lost" ? ["item"] : []);
      expect((await getRun(db, run.id))?.status).toBe(expected);
      if (expected === "lost" && scenario !== "runner setup") {
        const [admission, ...rest] = await db.run(listSchedulerAdmissionsSteps);
        expect(rest).toEqual([]);
        expect(admission!.jobId).not.toBe(old[0]!.jobId);
      } else if (scenario === "runner setup") {
        expect(await db.run((q) => takeRunnerSetupResumeSteps(q, "item", run.id))).toBe(true);
      } else {
        expect(await db.run(listSchedulerAdmissionsSteps)).toEqual(old);
      }
    } finally {
      await close();
    }
  });
});
