import { expect, onTestFinished, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  applyWorkItemEventSteps,
  claimNextJob,
  getJob,
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  listJobs,
  recoverOnStartup,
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

test(
  "a control plane that starts leaves the job alone that another one claimed meanwhile",
  async () => {
    const { f, job } = await started();
    await heartbeatInstance(f.db, f.first.instanceId, Date.now() - 2 * INSTANCE_DEAD_MS);
    const second = await f.plane();
    await seed(f.db, (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, job.id)));
    const { id } = await f.item();
    await recoverOnStartup(f.db, Date.now(), {
      instanceId: second.instanceId,
      beforeClaim: async () => {
        await f.plane();
        const claim = { workerId: "third", queues: [JOB_KIND.start], now: Date.now() };
        expect((await claimNextJob(f.db, claim))?.id).toBe(job.id);
      },
    });
    expect(await getJob(f.db, job.id)).toMatchObject({
      status: "running",
      lockedBy: expect.stringContaining("third:"),
    });
    const open = (await listJobs(f.db)).filter(
      ({ status, payload }) =>
        ["pending", "running"].includes(status) && (payload as { itemId?: string }).itemId === id,
    );
    expect(open.map((row) => row.id)).toEqual([job.id]);
  },
  TIMEOUT,
);

test(
  "a control plane that lost its lease doesn't start the work that another one starts now",
  async () => {
    const f = await turnPlanes();
    onTestFinished(() => f.close());
    await f.start();
    const [claimed, over] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const slow = await f.plane(undefined, async () => {
      const lost = { lockedBy: "slow", lockedUntil: 1 };
      await seed(f.db, (q) =>
        q.orm.update(q.t.job).set(lost).where(eq(q.t.job.queue, JOB_KIND.start)),
      );
      void next.look();
      await claimed.promise;
    });
    const next = await f.plane(undefined, async () => {
      claimed.resolve();
      await over.promise;
    });
    await slow.look();
    over.resolve();
    await f.turn(next);
    expect(await f.turns()).toMatchObject([{ number: 1, state: "away" }]);
  },
  TIMEOUT,
);

test(
  "work that a control plane was starting when it shut down goes on at another one",
  async () => {
    const f = await turnPlanes();
    onTestFinished(() => f.close());
    await f.start();
    let stopping: Promise<void> | undefined;
    const old = await f.plane(undefined, async () => {
      if ((await f.item()).state === "running") stopping ??= old.orchestrator.shutdown();
    });
    await old.look();
    await stopping;
    expect(stopping).toBeDefined();
    await f.turn(await f.plane());
    expect(await f.turns()).toMatchObject([{ number: 1, state: "away" }]);
  },
  TIMEOUT,
);
