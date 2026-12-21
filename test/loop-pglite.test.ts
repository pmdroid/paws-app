import { afterEach, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  cancelUnhandledJobSteps,
  getJobSteps,
  JobLoop,
  listJobs,
  registerInstanceSteps,
  removeUnknownRecurringJobsSteps,
  setJournalSink,
  stopInstanceSteps,
  type Job,
} from "../src/db";
import { describePglite, seed, type PgliteTestDb } from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

async function removal(
  connect: () => Promise<PgliteTestDb>,
  versions: readonly (string | null)[],
  minutes: number,
  stopOtherAtMinute = 0,
) {
  const handle = await connect();
  open.push(handle);
  const { db } = handle;
  const clock = new FakeClock(1_000);
  const ids: string[] = [];
  for (const version of versions) {
    const input = { role: "worker" as const, host: "h", version, now: clock.now() };
    ids.push((await db.run((q) => registerInstanceSteps(q, input))).id);
  }
  const recurring = { runAt: 86_400_000, createdAt: 0, recurringEveryMs: 1_000 };
  await seed(db, (q) =>
    q.orm.insert(q.t.job).values([
      { id: 1, queue: "gone", ...recurring },
      { id: 2, queue: "kept", ...recurring },
    ]),
  );
  const left = async () => (await listJobs(db)).map((job) => job.queue);
  const loop = new JobLoop(db, clock, { instanceId: ids[0] });
  const removals = loop as unknown as { removeUnknownRecurring(): Promise<number | null> };
  const remove = removals.removeUnknownRecurring.bind(loop);
  let removalAttempts = 0;
  removals.removeUnknownRecurring = () => {
    removalAttempts += 1;
    return remove();
  };
  loop.register("kept", () => {});
  const lines: string[] = [];
  const beforeStop: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const controller = new AbortController();
  try {
    await loop.run(controller.signal, async () => {
      clock.advance(30_000);
      const minute = (clock.now() - 1_000) / 60_000;
      if (minute >= minutes) return controller.abort();
      await seed(db, (q) => q.orm.update(q.t.instance).set({ heartbeatAt: clock.now() }));
      if (minute !== stopOtherAtMinute) return;
      beforeStop.push(...(await left()));
      await db.run((q) => stopInstanceSteps(q, ids[1]!, clock.now()));
    });
  } finally {
    restore();
  }
  return { left: await left(), lines, beforeStop, removalAttempts };
}

const REMOVED = {
  left: ["kept"],
  lines: ["job 1 gone recurring definition removed: No handler for gone"],
};

describePglite((connect) => {
  test("two workers on one version remove a recurring row without a handler once", async () => {
    expect(await removal(connect, ["1", "1"], 6)).toMatchObject(REMOVED);
  });

  test.each([
    ["1", "2"],
    [null, null],
  ])("a worker on %p beside one on %p keeps the row until that one stops", async (own, other) => {
    const outcome = await removal(connect, [own, other], 11, 6);
    expect(outcome).toMatchObject({ ...REMOVED, beforeStop: ["gone", "kept"] });
  });

  test("a single instance removes the row at start", async () => {
    expect(await removal(connect, ["1"], 1)).toMatchObject(REMOVED);
  });

  test("a recurring row for a registered queue is never removed", async () => {
    expect(await removal(connect, [null], 11)).toMatchObject(REMOVED);
  });

  test("the loop stops retrying the removal after one pass", async () => {
    const outcome = await removal(connect, ["1", "2"], 16, 1);
    expect(outcome).toMatchObject({ ...REMOVED, removalAttempts: 2 });
  });

  test("recurring jobs without a registered handler are removed", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await seed(db, (q) =>
      q.orm.insert(q.t.job).values([
        { id: 1, queue: "known", runAt: 0, createdAt: 0, recurringEveryMs: 1_000 },
        { id: 2, queue: "unknown", runAt: 0, createdAt: 0, recurringEveryMs: 1_000 },
        { id: 3, queue: "unknown", runAt: 0, createdAt: 0 },
      ]),
    );
    expect(await db.run((q) => removeUnknownRecurringJobsSteps(q, ["known"]))).toEqual([
      { id: 2, queue: "unknown" },
    ]);
    const left = await db.run((q) =>
      q.all(q.orm.select({ id: q.t.job.id }).from(q.t.job).orderBy(asc(q.t.job.id))),
    );
    expect(left).toEqual([{ id: 1 }, { id: 3 }]);
    expect(await db.run((q) => removeUnknownRecurringJobsSteps(q, []))).toEqual([
      { id: 1, queue: "known" },
    ]);
  });

  test("a claimed job without a handler is cancelled only under its own claim", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await seed(db, (q) =>
      q.orm.insert(q.t.job).values({
        id: 1,
        queue: "gone",
        runAt: 0,
        createdAt: 0,
        status: "running",
        lockedBy: "w1",
        lockedUntil: 50,
      }),
    );
    const claimed = (await db.run((q) => getJobSteps(q, 1)))!;
    const other: Job = { ...claimed, lockedBy: "w2" };
    expect(await db.run((q) => cancelUnhandledJobSteps(q, other, "No handler for gone", 10))).toBe(
      false,
    );
    expect(
      await db.run((q) => cancelUnhandledJobSteps(q, claimed, "No handler for gone", 10)),
    ).toBe(true);
    const row = await db.run((q) =>
      q.one(
        q.orm
          .select({
            status: q.t.job.status,
            lastError: q.t.job.lastError,
            finishedAt: q.t.job.finishedAt,
            lockedBy: q.t.job.lockedBy,
            lockedUntil: q.t.job.lockedUntil,
          })
          .from(q.t.job)
          .where(eq(q.t.job.id, 1)),
      ),
    );
    expect(row).toEqual({
      status: "cancelled",
      lastError: "No handler for gone",
      finishedAt: 10,
      lockedBy: null,
      lockedUntil: null,
    });
    expect(
      await db.run((q) => cancelUnhandledJobSteps(q, claimed, "No handler for gone", 11)),
    ).toBe(false);
  });
});
