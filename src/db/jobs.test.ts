import { afterEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  actionableDueSteps,
  cancelOpenJobs,
  claimNextJob,
  completeJob,
  enqueueJob,
  enqueueJobOnce,
  reenqueueJob,
  jobVersionCurrent,
  failJob,
  extendJobLease,
  getJob,
  insertQueuedItem,
  joinMergeQueue,
  leaveMergeQueue,
  listJobs,
  listMergeQueues,
  openPostgres,
  parkLeasedJob,
  retryLeasedJobSteps,
  postgresDb,
  type Db,
} from "./index";
import { json, seed } from "../../test/pglite-fixtures";
import { pgliteServer, serverPostgres, tempStore } from "../../test/pglite";

const stores: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function queue(clock = new FakeClock(1_000), leaseMs = 5_000) {
  const store = await tempStore();
  stores.push(store);
  return { db: store.db, clock, leaseMs };
}

function admit(db: Db, itemId: string, jobId: number, now: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.schedulerAdmission).values({
      itemId,
      jobId,
      projectKey: "*",
      repositoryKey: "repo",
      paths: json(db, []),
      hot: 0,
      createdAt: now,
    }),
  );
}

async function bindRepo(db: Db, itemId: string, owner: string, repo: string) {
  await bindWorkItemRepository(db, itemId, {
    owner,
    repo,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
  });
}

async function enqueueMerge(db: Db, clock: FakeClock, itemId: string) {
  return await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId },
    now: clock.now(),
  });
}

async function claim(
  db: Db,
  clock: FakeClock,
  queues: string[],
  workerId = "worker",
  leaseMs = 5_000,
) {
  return await claimNextJob(db, { workerId, leaseMs, now: clock.now(), queues });
}

async function holdMergeQueuePlace(db: Db, clock: FakeClock, id: string, lane = "") {
  await beginImplementRun(db, id, clock.now());
  await applyWorkItemEvent(db, id, "turn_ended");
  await applyWorkItemEvent(db, id, "closeout_accepted");
  await joinMergeQueue(db, {
    itemId: id,
    repository: "acme/one",
    lane,
    now: clock.now(),
  });
}

describe("job queue", () => {
  test("item cancellation stays local while explicit merge-lane cancellation unions scopes", async () => {
    const { db, clock } = await queue();
    const own = await enqueueMerge(db, clock, "own");
    const other = await enqueueMerge(db, clock, "other");
    const otherResume = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: "other" },
      now: clock.now(),
    });
    const command = await enqueueJob(db, {
      queue: JOB_KIND.command,
      payload: { itemId: "own" },
      now: clock.now(),
    });
    expect(await cancelOpenJobs(db, { itemId: "own", reason: "local", now: clock.now() })).toBe(1);
    expect((await getJob(db, own))?.status).toBe("cancelled");
    expect((await getJob(db, other))?.status).toBe("pending");
    expect((await getJob(db, otherResume))?.status).toBe("pending");

    const ownResume = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: "own" },
      now: clock.now(),
    });
    expect(
      await cancelOpenJobs(db, {
        itemId: "own",
        mergeLane: true,
        reason: "global",
        now: clock.now(),
      }),
    ).toBe(2);
    expect((await getJob(db, ownResume))?.status).toBe("cancelled");
    expect((await getJob(db, other))?.status).toBe("cancelled");
    expect((await getJob(db, otherResume))?.status).toBe("pending");
    expect((await getJob(db, command))?.status).toBe("pending");
  });

  test("a timer row stays unclaimed until its run_at", async () => {
    const { db, clock } = await queue();
    await enqueueJob(db, { queue: "tick", runAt: clock.now() + 5_000, now: clock.now() });
    expect(await claim(db, clock, ["tick"])).toBeNull();
    clock.advance(5_000);
    expect((await claim(db, clock, ["tick"]))?.queue).toBe("tick");
  });

  test("actionable due work matches what a claim can take", async () => {
    const { db, clock } = await queue();
    const due = await enqueueJob(db, {
      queue: "tick",
      runAt: clock.now() - 1_000,
      now: clock.now(),
    });
    await enqueueJob(db, { queue: "tick", runAt: clock.now() + 5_000, now: clock.now() });
    await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "unreserved" },
      runAt: clock.now() - 60_000,
      now: clock.now(),
    });
    expect(await db.run((q) => actionableDueSteps(q, clock.now()))).toEqual({
      count: 1,
      oldestRunAt: clock.now() - 1_000,
    });
    expect((await claim(db, clock, ["tick"]))?.id).toBe(due);
    expect(await db.run((q) => actionableDueSteps(q, clock.now()))).toEqual({
      count: 0,
      oldestRunAt: null,
    });
  });

  test("an unregistered queue does not block a job this process can run", async () => {
    const { db, clock } = await queue();
    await enqueueJob(db, { queue: "mystery", now: clock.now() });
    await enqueueJob(db, { queue: "work", now: clock.now() });
    const claimed = await claim(db, clock, ["work"]);
    expect(claimed?.queue).toBe("work");
    expect((await listJobs(db)).find((job) => job.queue === "mystery")?.status).toBe("pending");
  });

  test("stop commands are claimed ahead of other due work", async () => {
    const { db, clock } = await queue();
    await enqueueJob(db, { queue: "work", now: clock.now() });
    await enqueueJob(db, { queue: "core.command", priority: 0, now: clock.now() });
    expect((await claim(db, clock, ["work", "core.command"]))?.queue).toBe("core.command");
  });

  test("a second worker cannot take a live lease, and an expired lease can be reclaimed", async () => {
    const { db, clock } = await queue(new FakeClock(0), 1_000);
    await enqueueJob(db, { queue: "work", maxAttempts: 5, now: clock.now() });
    const first = await claim(db, clock, ["work"], "a", 1_000);
    expect(first).not.toBeNull();
    clock.advance(999);
    expect(await claim(db, clock, ["work"], "b", 1_000)).toBeNull();
    clock.advance(1);
    const second = await claim(db, clock, ["work"], "b", 1_000);
    expect(second?.id).toBe(first?.id);
    expect(second?.attempts).toBe(2);
    expect(first !== null && (await completeJob(db, first, clock.now()))).toBe(false);
    expect(second !== null && (await completeJob(db, second, clock.now()))).toBe(true);
    expect(second !== null && (await getJob(db, second.id))?.status).toBe("done");
  });

  test("retries with backoff and then fails the job", async () => {
    const { db, clock } = await queue();
    const created = await enqueueJob(db, {
      queue: "work",
      maxAttempts: 2,
      now: clock.now(),
    });
    const first = await claim(db, clock, ["work"]);
    expect(first).not.toBeNull();
    const retried =
      first === null ? null : await failJob(db, first, new Error("nope"), { now: clock.now() });
    expect(retried?.status).toBe("pending");
    expect(retried?.runAt).toBe(clock.now() + 1_000);
    expect(await claim(db, clock, ["work"])).toBeNull();
    clock.advance(1_000);
    const second = await claim(db, clock, ["work"]);
    expect(second?.attempts).toBe(2);
    expect(
      second !== null &&
        (await failJob(db, second, new Error("still nope"), { now: clock.now() }))?.status,
    ).toBe("dead");
    expect(
      (await listJobs(db)).filter((job) => job.status === "dead").map((job) => job.id),
    ).toEqual([created]);
    expect(await claim(db, clock, ["work"])).toBeNull();
  });

  test("a recurring row arms its next fire after success", async () => {
    const { db, clock } = await queue();
    await enqueueJob(db, { queue: "poll", recurringEveryMs: 5_000, now: clock.now() });
    const first = await claim(db, clock, ["poll"]);
    expect(first !== null && (await completeJob(db, first, clock.now()))).toBe(true);
    const armed = first === null ? null : await getJob(db, first.id);
    expect(armed?.status).toBe("pending");
    expect(armed?.fireCount).toBe(1);
    expect(armed?.attempts).toBe(0);
    expect(armed?.runAt).toBe(clock.now() + 5_000);
    clock.advance(4_999);
    expect(await claim(db, clock, ["poll"])).toBeNull();
    clock.advance(1);
    const second = await claim(db, clock, ["poll"]);
    expect(second !== null && (await completeJob(db, second, clock.now()))).toBe(true);
    expect(first !== null && (await getJob(db, first.id))?.fireCount).toBe(2);
  });

  test("a recurring row that exhausts its attempts still arms the next fire", async () => {
    const { db, clock } = await queue();
    const created = await enqueueJob(db, {
      queue: "poll",
      recurringEveryMs: 5_000,
      maxAttempts: 1,
      now: clock.now(),
    });
    const claimed = await claim(db, clock, ["poll"]);
    const next =
      claimed === null ? null : await failJob(db, claimed, new Error("blip"), { now: clock.now() });
    expect(next?.status).toBe("pending");
    expect(next?.attempts).toBe(0);
    expect(next?.fireCount).toBe(0);
    expect(next?.lastError).toBe("blip");
    expect(next?.runAt).toBe(clock.now() + 5_000);
    expect((await listJobs(db)).filter((job) => job.status === "dead")).toHaveLength(0);
    expect(next?.id).toBe(created);
  });

  test("a retry waits out the error's retryAfterMs when it is longer than the backoff", async () => {
    const { db, clock } = await queue();
    await enqueueJob(db, { queue: "work", now: clock.now() });
    const claimed = await claim(db, clock, ["work"]);
    const rateLimited = Object.assign(new Error("rate limited"), { retryAfterMs: 90_000 });
    const next =
      claimed === null ? null : await failJob(db, claimed, rateLimited, { now: clock.now() });
    expect(next?.status).toBe("pending");
    expect(next?.runAt).toBe(clock.now() + 90_000);
  });

  test("two connections never claim the same row", async () => {
    const clock = new FakeClock(0);
    const server = await pgliteServer();
    const second = openPostgres(server.url);
    stores.push(server, { close: () => second.$client.close() });
    const left = server.store;
    const right = postgresDb(second);
    for (let index = 0; index < 20; index += 1) {
      await enqueueJob(left, { queue: "tick", jobKey: `job-${index}`, now: clock.now() });
    }
    const claimed: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      const job = await claimNextJob(index % 2 === 0 ? left : right, {
        workerId: index % 2 === 0 ? "left" : "right",
        now: clock.now(),
        queues: ["tick"],
      });
      expect(job).not.toBeNull();
      if (job) claimed.push(job.id);
    }
    expect(new Set(claimed).size).toBe(20);
    expect(await claim(left, clock, ["tick"], "left")).toBeNull();
    expect(await claim(right, clock, ["tick"], "right")).toBeNull();
  });

  test("a ready start needs its own reservation", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    expect(await claim(db, clock, [JOB_KIND.start])).toBeNull();
    await admit(db, "eng-1", id, clock.now());
    expect((await claim(db, clock, [JOB_KIND.start]))?.id).toBe(id);
  });

  test("a queued start with old capacity bookkeeping still needs admission", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: {
        itemId: "eng-1",
        capacityWait: { since: clock.now(), attempt: 0, runnerIds: ["busy"] },
      },
      now: clock.now(),
    });
    expect(await claim(db, clock, [JOB_KIND.start])).toBeNull();
    await admit(db, "eng-1", id, clock.now());
    expect((await claim(db, clock, [JOB_KIND.start]))?.id).toBe(id);
  });

  test("a start parked for a runner slot is claimed again after the item is running", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await beginImplementRun(db, "eng-1", clock.now());
    const parked = await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: {
        itemId: "eng-1",
        capacityWait: { since: clock.now(), attempt: 0, runnerIds: ["runner-1"] },
      },
      now: clock.now(),
    });
    expect((await claim(db, clock, [JOB_KIND.start]))?.id).toBe(parked);
  });

  test("the in-flight item can resume while another start waits", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await beginImplementRun(db, "eng-1", clock.now());
    await applyWorkItemEvent(db, "eng-1", "lease_expired");
    await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "eng-2" },
      priority: 0,
      now: clock.now(),
    });
    await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: "eng-1" },
      priority: 5,
      now: clock.now(),
    });
    const claimed = await claim(db, clock, [JOB_KIND.start, JOB_KIND.resume]);
    expect(claimed?.queue).toBe(JOB_KIND.resume);
    expect(claimed?.payload).toEqual({ itemId: "eng-1" });
    expect(await claim(db, clock, [JOB_KIND.start])).toBeNull();
  });

  test("two merge jobs for different repositories are both claimed", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await bindRepo(db, "eng-1", "acme", "one");
    await bindRepo(db, "eng-2", "acme", "two");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    const first = await claim(db, clock, [JOB_KIND.merge]);
    const second = await claim(db, clock, [JOB_KIND.merge]);
    expect(first?.payload).toEqual({ itemId: "eng-1" });
    expect(second?.payload).toEqual({ itemId: "eng-2" });
    expect(first?.status).toBe("running");
    expect(second?.status).toBe("running");
  });

  test("a second merge job for the same repository is not claimed", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await bindRepo(db, "eng-1", "acme", "one");
    await bindRepo(db, "eng-2", "Acme", "ONE");
    await holdMergeQueuePlace(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    expect(await claim(db, clock, [JOB_KIND.merge])).toBeNull();
  });

  test("merge jobs in one repository's different project lanes are both claimed, each first in its lane", async () => {
    const { db, clock } = await queue();
    for (const id of ["eng-1", "eng-2"]) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await bindRepo(db, id, "acme", "one");
    }
    await holdMergeQueuePlace(db, clock, "eng-1", "project-a");
    await holdMergeQueuePlace(db, clock, "eng-2", "project-b");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-2" });
    expect(
      (await listMergeQueues(db)).map((entry) => [
        entry.itemId,
        entry.lane,
        entry.position,
        entry.total,
      ]),
    ).toEqual([
      ["eng-1", "project-a", 1, 1],
      ["eng-2", "project-b", 1, 1],
    ]);
  });

  test("a second merge job in the same project lane is not claimed", async () => {
    const { db, clock } = await queue();
    for (const id of ["eng-1", "eng-2"]) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await bindRepo(db, id, "acme", "one");
    }
    await holdMergeQueuePlace(db, clock, "eng-1", "project-a");
    await holdMergeQueuePlace(db, clock, "eng-2", "project-a");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    expect(await claim(db, clock, [JOB_KIND.merge])).toBeNull();
    expect(
      (await listMergeQueues(db)).map((entry) => [entry.itemId, entry.position, entry.aheadItemId]),
    ).toEqual([
      ["eng-1", 1, null],
      ["eng-2", 2, "eng-1"],
    ]);
  });

  test("[merge] parallel lets that many merge jobs of one lane hold leases at once", async () => {
    const { db, clock } = await queue();
    const ids = ["eng-1", "eng-2", "eng-3"];
    for (const id of ids) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await bindRepo(db, id, "acme", "one");
      await holdMergeQueuePlace(db, clock, id, "project-a");
      await enqueueMerge(db, clock, id);
    }
    const options = { workerId: "worker", leaseMs: 5_000, now: clock.now(), mergeParallel: 2 };
    const claimed = [];
    for (let i = 0; i < 3; i++)
      claimed.push((await claimNextJob(db, { ...options, queues: [JOB_KIND.merge] }))?.payload);
    expect(claimed).toEqual([{ itemId: "eng-1" }, { itemId: "eng-2" }, undefined]);
  });

  test("a merge job with no queue place yet waits only for the repository-wide lane", async () => {
    const { db, clock } = await queue();
    for (const id of ["eng-1", "eng-2", "eng-3"]) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await bindRepo(db, id, "acme", "one");
    }
    await holdMergeQueuePlace(db, clock, "eng-1", "project-a");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    const unplaced = await claim(db, clock, [JOB_KIND.merge]);
    expect(unplaced?.payload).toEqual({ itemId: "eng-2" });
    expect(unplaced !== null && (await completeJob(db, unplaced, clock.now()))).toBe(true);

    await holdMergeQueuePlace(db, clock, "eng-3");
    await enqueueMerge(db, clock, "eng-3");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-3" });
    await enqueueMerge(db, clock, "eng-2");
    expect(await claim(db, clock, [JOB_KIND.merge])).toBeNull();
  });

  test("a merge job whose item waits outside the merge queue does not hold the lane", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await bindRepo(db, "eng-1", "acme", "one");
    await bindRepo(db, "eng-2", "acme", "one");
    await holdMergeQueuePlace(db, clock, "eng-1");
    await leaveMergeQueue(db, "eng-1");
    await enqueueMerge(db, clock, "eng-1");
    await enqueueMerge(db, clock, "eng-2");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-2" });
  });

  test("a start job is claimed while a merge job is running", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await bindRepo(db, "eng-1", "acme", "one");
    await enqueueMerge(db, clock, "eng-1");
    expect((await claim(db, clock, [JOB_KIND.merge]))?.payload).toEqual({ itemId: "eng-1" });
    await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const startId = await enqueueJob(db, {
      queue: JOB_KIND.start,
      payload: { itemId: "eng-2" },
      now: clock.now(),
    });
    await admit(db, "eng-2", startId, clock.now());
    expect((await claim(db, clock, [JOB_KIND.start]))?.payload).toEqual({ itemId: "eng-2" });
  });

  test("an open dedupe key collapses to one pending row", async () => {
    const { db, clock } = await queue();
    const first = await enqueueJobOnce(db, {
      queue: "tick",
      jobKey: "poller",
      now: clock.now(),
    });
    const second = await enqueueJobOnce(db, {
      queue: "tick",
      jobKey: "poller",
      now: clock.now(),
    });
    expect(second).toBe(first);
    expect(await listJobs(db)).toHaveLength(1);
  });
});

for (const operation of ["complete", "fail", "extend"] as const) {
  for (const scenario of ["reclaimed", "recurring-failure", "cancelled"] as const) {
    test(`stale ${operation} cannot change a ${scenario} claim with a reused worker identity`, async () => {
      const { db, clock } = await queue();
      const id = await enqueueJob(db, {
        queue: "work",
        now: clock.now(),
        ...(scenario === "recurring-failure" ? { recurringEveryMs: 1, maxAttempts: 1 } : {}),
      });
      const first = (await claim(db, clock, ["work"]))!;
      if (scenario === "reclaimed") clock.advance(5_000);
      if (scenario === "recurring-failure") {
        expect(
          await failJob(db, first, new Error("first fire failed"), { now: clock.now() }),
        ).not.toBeNull();
        clock.advance(1);
      }
      if (scenario === "cancelled")
        await seed(db, (q) =>
          q.orm
            .update(q.t.job)
            .set({ status: "cancelled", lockedBy: null, lockedUntil: null })
            .where(eq(q.t.job.id, id)),
        );
      if (scenario === "reclaimed" || scenario === "recurring-failure") {
        const replacement = (await claim(db, clock, ["work"]))!;
        expect(replacement).not.toBeNull();
      }
      const before = await getJob(db, id);
      const changed =
        operation === "complete"
          ? await completeJob(db, first, clock.now())
          : operation === "fail"
            ? await failJob(db, first, new Error("stale failure"), { now: clock.now() })
            : await extendJobLease(db, first, clock.now(), 60_000);
      expect(changed).toBe(operation === "fail" ? null : false);
      expect(await getJob(db, id)).toEqual(before);
    });
  }
}

for (const operation of ["complete", "fail", "extend"] as const) {
  test(`a late ${operation} still applies when nobody reclaimed the expired claim`, async () => {
    const { db, clock } = await queue();
    const id = await enqueueJob(db, { queue: "work", now: clock.now() });
    const first = (await claim(db, clock, ["work"]))!;
    clock.advance(5_000);
    const changed =
      operation === "complete"
        ? await completeJob(db, first, clock.now())
        : operation === "fail"
          ? await failJob(db, first, new Error("late failure"), { now: clock.now() })
          : await extendJobLease(db, first, clock.now(), 60_000);
    expect(changed).toBeTruthy();
    expect((await getJob(db, id))?.status).toBe(
      operation === "complete" ? "done" : operation === "fail" ? "pending" : "running",
    );
  });
}

async function racingQueue(clock = new FakeClock(1_000)) {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  if (!base) return await queue(clock);
  const server = await serverPostgres(base, 4);
  stores.push(server);
  return { db: server.store, clock };
}

async function race(db: Db, clock: FakeClock, queues: string[], options = {}) {
  return await Promise.all(
    ["a", "b"].map((workerId) =>
      claimNextJob(db, { workerId, leaseMs: 5_000, now: clock.now(), queues, ...options }),
    ),
  );
}

describe("concurrent claims", () => {
  test("two connections racing for one due job: exactly one receives it", async () => {
    const { db, clock } = await racingQueue();
    for (let trial = 0; trial < 50; trial += 1) {
      await enqueueJob(db, { queue: "tick", jobKey: `race-${trial}`, now: clock.now() });
      const claimed = (await race(db, clock, ["tick"])).filter((job) => job !== null);
      expect(claimed).toHaveLength(1);
      expect(await completeJob(db, claimed[0]!, clock.now())).toBe(true);
    }
  });

  test("two independent jobs both progress", async () => {
    const { db, clock } = await racingQueue();
    for (const key of ["one", "two"]) await enqueueJob(db, { queue: "tick", jobKey: key, now: 0 });
    const claimed = await race(db, clock, ["tick"]);
    expect(new Set(claimed.map((job) => job?.id)).size).toBe(2);
    for (const job of claimed) expect(await completeJob(db, job!, clock.now())).toBe(true);
  });

  test("jobs for the same item hold one lease under the race", async () => {
    const { db, clock } = await racingQueue();
    for (const key of ["first", "second"])
      await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        jobKey: key,
        payload: { itemId: "eng-1" },
        now: clock.now(),
      });
    expect((await race(db, clock, [JOB_KIND.reverify])).filter(Boolean)).toHaveLength(1);
  });

  test("merge jobs of one lane stay within [merge] parallel under the race", async () => {
    const { db, clock } = await racingQueue();
    for (const id of ["eng-1", "eng-2", "eng-3"]) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await bindRepo(db, id, "acme", "one");
      await holdMergeQueuePlace(db, clock, id, "project-a");
      await enqueueMerge(db, clock, id);
    }
    expect((await race(db, clock, [JOB_KIND.merge])).filter(Boolean)).toHaveLength(1);
    const more = await race(db, clock, [JOB_KIND.merge], { mergeParallel: 2 });
    expect(more.filter(Boolean)).toHaveLength(1);
  });

  test("after a lease expires, the replacement finishes and the stale owner cannot complete", async () => {
    const { db, clock } = await racingQueue();
    await enqueueJob(db, { queue: "tick", now: clock.now() });
    const [stale] = (await race(db, clock, ["tick"])).filter((job) => job !== null);
    clock.advance(5_000);
    const [replacement] = (await race(db, clock, ["tick"])).filter((job) => job !== null);
    expect(replacement?.id).toBe(stale?.id);
    expect(await completeJob(db, stale!, clock.now())).toBe(false);
    expect(await completeJob(db, replacement!, clock.now())).toBe(true);
  });
});

describe("leased job writes", () => {
  test("parking a leased job keeps the earlier run_at, sets the payload, and frees the lease", async () => {
    const { db, clock, leaseMs } = await queue();
    const id = await enqueueJob(db, { queue: "x", payload: { a: 1 }, now: clock.now() });
    const job = (await claimNextJob(db, { now: clock.now(), leaseMs }))!;
    expect(
      await parkLeasedJob(db, job, {
        runAt: clock.now() + 10_000,
        payload: { a: 2 },
        attempts: -1,
        now: clock.now(),
      }),
    ).toBe(true);
    expect(await getJob(db, id)).toMatchObject({
      status: "pending",
      runAt: clock.now() + 10_000,
      attempts: 0,
      lockedBy: null,
      payload: { a: 2 },
    });
  });

  test("a park or retry after the lease expired or moved on is lost", async () => {
    const { db, clock, leaseMs } = await queue();
    await enqueueJob(db, { queue: "x", now: clock.now() });
    const job = (await claimNextJob(db, { now: clock.now(), leaseMs }))!;
    clock.advance(leaseMs + 1);
    expect(
      await parkLeasedJob(db, job, {
        runAt: clock.now(),
        payload: {},
        attempts: 0,
        now: clock.now(),
      }),
    ).toBe(false);
    const again = (await claimNextJob(db, { now: clock.now(), leaseMs }))!;
    expect(await db.run((q) => retryLeasedJobSteps(q, job, clock.now() + 1_000, "boom"))).toBe(
      false,
    );
    expect(await db.run((q) => retryLeasedJobSteps(q, again, clock.now() + 1_000, "boom"))).toBe(
      true,
    );
    expect(await getJob(db, again.id)).toMatchObject({
      status: "pending",
      lastError: "boom",
    });
  });
});

test.each(["done", "cancelled", "dead"] as const)(
  "explicit revival refreshes a %s row while lifetime dedupe retains it",
  async (status) => {
    const { db } = await queue();
    await insertQueuedItem(db, { id: "revive", now: 1 });
    const original = {
      queue: "test",
      jobKey: "revive",
      payload: { itemId: "revive", body: "old" },
      now: 1,
    };
    const id = await enqueueJobOnce(db, original);
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.job)
          .set({ status, attempts: 7, finishedAt: 2, lastError: "old" })
          .where(eq(q.t.job.id, id)),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ version: sql`${q.t.workItem.version} + 1` })
          .where(eq(q.t.workItem.id, "revive")),
    );
    const fresh = { ...original, payload: { itemId: "revive", body: "new" }, now: 3 };
    expect(await enqueueJobOnce(db, fresh)).toBe(id);
    expect(await getJob(db, id)).toMatchObject({
      status,
      attempts: 7,
      payload: original.payload,
    });
    expect(await reenqueueJob(db, fresh)).toEqual({ id, pending: true });
    expect(await getJob(db, id)).toMatchObject({
      status: "pending",
      attempts: 0,
      runAt: 3,
      finishedAt: null,
      lastError: null,
      payload: fresh.payload,
    });
    expect(await jobVersionCurrent(db, (await getJob(db, id))!)).toBe(true);
    expect(await reenqueueJob(db, { ...fresh, now: 4, payload: {} })).toEqual({
      id,
      pending: true,
    });
    expect((await getJob(db, id))?.payload).toEqual(fresh.payload);
    const leased = (await claimNextJob(db, { now: 4, queues: ["test"] }))!;
    expect(await reenqueueJob(db, { ...fresh, now: 5, payload: {} })).toEqual({
      id,
      pending: false,
    });
    expect(await getJob(db, id)).toEqual(leased);
    expect(await listJobs(db)).toHaveLength(1);
  },
);
