import { expect, onTestFinished, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  applyWorkItemEventSteps,
  getJob,
  listJobs,
  saveCheckpointSteps,
  sessionActivitySteps,
} from "../src/db";
import { seed } from "./pglite-fixtures";
import { follower, turnPlanes } from "./turn-planes";

const TIMEOUT = 60_000;

async function started() {
  const f = await turnPlanes();
  onTestFinished(() => f.close());
  await f.start();
  await f.turn(f.first);
  return { f, job: (await follower(f.db))! };
}

test(
  "a Closeout that a control plane began before it died goes on at the next look",
  async () => {
    const { f, job } = await started();
    const { id } = await f.item();
    await f.db.transaction(function* (q) {
      const { checkpoint } = yield* applyWorkItemEventSteps(q, id, "turn_ended");
      yield* saveCheckpointSteps(q, id, {
        ...checkpoint,
        phase: "verifying",
        baseSha: f.candidate,
        wipCommit: f.candidate,
      });
    });
    const held = { status: "running", lockedBy: "gone", runAt: 0, lockedUntil: 1 } as const;
    await seed(f.db, (q) => q.orm.update(q.t.job).set(held).where(eq(q.t.job.id, job.id)));
    const second = await f.plane();
    await f.until(async () => {
      await second.look();
      return (await getJob(f.db, job.id))?.status !== "running";
    }, "the next control plane");
    const closeouts = (await listJobs(f.db)).filter(({ queue }) => queue === JOB_KIND.reverify);
    expect(closeouts).toMatchObject([{ status: "pending" }]);
    expect(closeouts[0]!.runAt).toBeLessThanOrEqual(Date.now());
    const notes = await f.db.run((q) => sessionActivitySteps(q, { itemId: id, sessionIds: [] }));
    expect(notes.map(({ body }) => body).join("\n")).not.toContain("without a result");
  },
  TIMEOUT,
);
