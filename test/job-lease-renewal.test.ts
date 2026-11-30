import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { enqueueJob, getJob, JobLoop, type Db, type JobContext } from "../src/db";
import { FakeClock } from "../src/core";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

function countingRuns(db: Db): { store: Db; runs: () => number } {
  let runs = 0;
  const store = new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "run") return value.bind(target);
      return (...args: unknown[]) => {
        runs += 1;
        return value.apply(target, args);
      };
    },
  });
  return { store, runs: () => runs };
}

test("filling the workers renews held leases in one query per claim", async () => {
  const handle = await tempStore();
  open.push(handle);
  const { db } = handle;
  const clock = new FakeClock(1_000);
  const workers = 16;
  for (let index = 0; index < workers; index++)
    await enqueueJob(db, { queue: "work", payload: { n: index }, now: clock.now() });
  const counted = countingRuns(db);
  const loop = new JobLoop(db, clock, { store: counted.store, concurrency: workers });
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  loop.register("work", async () => {
    held += 1;
    await released;
  });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  await waitFor(() => held === workers && loop.liveness().inFlight === workers, {
    what: "every worker to hold a job",
  });
  const runs = counted.runs();
  release();
  controller.abort();
  await running;
  expect(runs).toBeLessThan(workers * 6);
});

test("a lease another claim took is not renewed and its handler is told to stop", async () => {
  const handle = await tempStore();
  open.push(handle);
  const { db } = handle;
  const clock = new FakeClock(1_000);
  const first = await enqueueJob(db, { queue: "work", payload: { n: 1 }, now: clock.now() });
  const loop = new JobLoop(db, clock, { concurrency: 2 });
  let context = null as JobContext | null;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  loop.register("work", async (_job, current) => {
    context ??= current;
    await released;
  });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  const held = (await waitFor(() => context, { what: "the first job to start" }))!;
  const before = (await getJob(db, first))!;
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.job)
        .set({ lockedBy: "elsewhere", lockedUntil: 5_000 })
        .where(eq(q.t.job.id, first)),
    ),
  );
  clock.advance(1_000);
  await enqueueJob(db, { queue: "work", payload: { n: 2 }, now: clock.now() });
  await waitFor(() => held.signal.aborted, { what: "the lost claim to abort its handler" });
  const after = (await getJob(db, first))!;
  release();
  controller.abort();
  await running;
  expect(before.lockedBy).not.toBe("elsewhere");
  expect(after.lockedBy).toBe("elsewhere");
  expect(after.lockedUntil).toBe(5_000);
});
