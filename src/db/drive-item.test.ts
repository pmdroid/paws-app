import { expect, onTestFinished, test } from "bun:test";
import { eq } from "drizzle-orm";
import { workJobs } from "../../test/pglite-fixtures";
import { openQuestionPg } from "../../test/questions";
import {
  leaseRunnerWork,
  MINUTE,
  ORPHAN_GRACE_MS,
  World,
  type Fixture,
} from "../../test/workflow-world";
import { JOB_KIND } from "../core";
import { enqueueJob, getWorkItem, markRun, pgSchema, saveCheckpoint } from "./index";
import { driveItemSteps } from "./recovery";

async function setup(...items: Fixture[]) {
  const world = await World.seeded(items);
  onTestFinished(() => world.close());
  const { db } = world;
  const drive = (id: string) => db.transaction((q) => driveItemSteps(q, id, world.now));
  const finish = () => db.orm.update(pgSchema.job).set({ status: "done", finishedAt: world.now });
  const pending = async () => (await workJobs(db)).filter((j) => j.status === "pending");
  return { db, world, drive, finish, pending };
}

test("a queued item requests scheduling without bypassing admission, and only while undriven", async () => {
  const { db, world, drive, pending } = await setup(
    "queued",
    "paused",
    "awaiting_input",
    "completed",
  );
  expect(await drive("queued")).toBe("schedule");
  for (const id of ["absent", "paused", "awaiting_input", "completed"])
    expect(await drive(id)).toBeNull();
  expect(await pending()).toHaveLength(0);
  await enqueueJob(db, { queue: JOB_KIND.start, payload: { itemId: "queued" }, now: world.now });
  expect(await drive("queued")).toBeNull();
});

test.each([
  ["running", JOB_KIND.resume],
  ["recovering", JOB_KIND.resume],
  ["verifying_candidate", JOB_KIND.reverify],
  ["merge_queue", JOB_KIND.merge],
  ["merge_inflight", JOB_KIND.merge],
  ["merge_active_run", JOB_KIND.reverify],
] as const)(
  "two pickups of %s honor the grace period and leave one continuation",
  async (id, queue) => {
    const { db, world, drive, finish, pending } = await setup(id);
    await finish();
    world.advance(ORPHAN_GRACE_MS - 1);
    expect(await drive(id)).toBeNull();
    world.advance(1);
    expect((await Promise.all([drive(id), drive(id)])).sort()).toEqual([null, "requeued"]);
    const jobs = await pending();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.queue).toBe(queue);
    if (queue === JOB_KIND.merge) {
      expect((await getWorkItem(db, id))?.state).toBe("merge_queue");
      expect(jobs[0]?.payload).toMatchObject({
        itemId: id,
        head: "head",
        ...(id === "merge_inflight" ? { mergeCallInFlight: true } : {}),
      });
    }
  },
);

test.each(["local", "changed"])(
  "a %s candidate cannot bypass verification and go straight to merge",
  async (kind) => {
    const { db, world, drive, finish, pending } = await setup("merge_queue");
    await finish();
    if (kind === "local") await db.orm.update(pgSchema.workItem).set({ delivery: "local_branch" });
    else await saveCheckpoint(db, "merge_queue", { phase: "merge_queue", wipCommit: "changed" });
    world.advance(6 * MINUTE);
    expect(await drive("merge_queue")).toBe("requeued");
    expect((await pending()).map((j) => j.queue)).toEqual([JOB_KIND.reverify]);
  },
);

test("pickup leaves questions, requested stops, live runner work and unpublished bundles alone", async () => {
  const ids = ["running", "verifying_candidate", "recovering", "merge_queue"] as const;
  const { db, world, drive, finish, pending } = await setup(...ids);
  await finish();
  const run = async (id: string) => (await getWorkItem(db, id))!.currentRunId!;
  await leaseRunnerWork(db, await run("running"), world.now, 60 * MINUTE);
  await openQuestionPg(db, {
    itemId: "verifying_candidate",
    sessionId: "session-verifying_candidate",
    body: "Continue?",
    now: world.now,
  });
  await db.orm
    .update(pgSchema.workItem)
    .set({ cancelRequested: 1 })
    .where(eq(pgSchema.workItem.id, "merge_queue"));
  await enqueueJob(db, {
    queue: "publish_bundle",
    jobKey: "publish_bundle:" + (await run("recovering")) + ":1",
    payload: { receiptId: "receipt" },
    now: world.now,
  });
  world.advance(30 * MINUTE);
  for (const id of ids) expect(await drive(id)).toBeNull();
  expect((await pending()).map((j) => j.queue)).toEqual(["publish_bundle"]);
});

test("ten minutes without a run gets one fresh run, a second loss asks once", async () => {
  const { db, world, drive, finish, pending } = await setup("running");
  await finish();
  await markRun(db, (await getWorkItem(db, "running"))!.currentRunId!, "lost", world.now);
  world.advance(10 * MINUTE - 1);
  expect(await drive("running")).toBeNull();
  world.advance(1);
  expect(await drive("running")).toBe("requeued");
  expect(await pending()).toMatchObject([{ queue: JOB_KIND.resume, payload: { freshRun: true } }]);
  await finish();
  world.advance(10 * MINUTE);
  expect(await drive("running")).toBe("ask");
  expect(await drive("running")).toBeNull();
  expect((await pending()).map((j) => j.queue)).toEqual(["item.ask"]);
});
