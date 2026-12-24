import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  enqueueJob,
  getJob,
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  JobLoop,
  registerInstance,
  setJournalSink,
  stopInstance,
  type Db,
  type InstanceRole,
} from "../src/db";
import { describePglite, seed, type PgliteTestDb } from "./pglite-fixtures";

const KNOWN = 7;
const HOLD_READ_MS = 5_000;

type Body = (db: Db, clock: FakeClock, lines: string[]) => Promise<void>;

async function withDb(open: () => Promise<PgliteTestDb>, body: Body) {
  const { db, close } = await open();
  const journalled: string[] = [];
  const restore = setJournalSink((line) => {
    if (line.startsWith("job_claim_hold")) journalled.push(line);
  });
  try {
    await body(db, new FakeClock(INSTANCE_DEAD_MS), journalled);
  } finally {
    restore();
    await close();
  }
}

async function register(
  db: Db,
  clock: FakeClock,
  migrationCount: number | null,
  role: InstanceRole = "worker",
) {
  const { id } = await registerInstance(db, { role, host: role, version: null, now: clock.now() });
  await seed(db, (q) =>
    q.orm.update(q.t.instance).set({ migrationCount }).where(eq(q.t.instance.id, id)),
  );
  const ran: number[] = [];
  const loop = new JobLoop(db, clock, { workerId: id, instanceId: id });
  loop.register("work", (job) => {
    ran.push(job.id);
  });
  return { id, loop, ran };
}

const due = (db: Db, clock: FakeClock) => enqueueJob(db, { queue: "work", now: clock.now() });

async function poll(loop: JobLoop, clock: FakeClock, times = 1) {
  const controller = new AbortController();
  let left = times;
  await loop.run(controller.signal, async (ms) => {
    left -= 1;
    if (left === 0) controller.abort();
    else clock.advance(ms);
  });
}

async function heldBack(db: Db, clock: FakeClock) {
  const a = await register(db, clock, KNOWN);
  const b = await register(db, clock, KNOWN + 1);
  const id = await due(db, clock);
  await poll(a.loop, clock);
  expect(a.ran).toEqual([]);
  expect(await getJob(db, id)).toMatchObject({ status: "pending", attempts: 0 });
  return { a, b, id };
}

describePglite((open) => {
  test("a loop behind a live job-running instance's migrations leaves a due job to it", () =>
    withDb(open, async (db, clock) => {
      const { b, id } = await heldBack(db, clock);
      await poll(b.loop, clock);
      expect(b.ran).toEqual([id]);
      expect(await getJob(db, id)).toMatchObject({ status: "done", attempts: 1 });
    }));

  test("the loop claims again once the newer instance is marked stopped", () =>
    withDb(open, async (db, clock) => {
      const { a, b, id } = await heldBack(db, clock);
      await stopInstance(db, b.id, clock.now());
      clock.advance(HOLD_READ_MS);
      await poll(a.loop, clock);
      expect(a.ran).toEqual([id]);
    }));

  test("the loop claims again once the newer instance's heartbeat is too old", () =>
    withDb(open, async (db, clock) => {
      const { a, id } = await heldBack(db, clock);
      clock.advance(INSTANCE_DEAD_MS);
      await heartbeatInstance(db, a.id, clock.now());
      await poll(a.loop, clock);
      expect(a.ran).toEqual([id]);
    }));

  for (const [other, count, role] of [
    ["the same count", KNOWN, "worker"],
    ["no count", null, "worker"],
    ["a higher count in the web role", KNOWN + 1, "web"],
  ] as const)
    test(`a loop beside an instance with ${other} claims`, () =>
      withDb(open, async (db, clock, lines) => {
        const a = await register(db, clock, KNOWN);
        const b = await register(db, clock, count, role);
        const first = await due(db, clock);
        await poll(a.loop, clock);
        expect(a.ran).toEqual([first]);
        if (role === "web") return;
        const second = await due(db, clock);
        await poll(b.loop, clock);
        expect(b.ran).toEqual([second]);
        expect(lines).toEqual([]);
      }));

  test("a job the loop holds when a newer instance registers finishes normally", () =>
    withDb(open, async (db, clock) => {
      const a = await register(db, clock, KNOWN);
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => (release = resolve));
      a.loop.register("work", async (job) => {
        a.ran.push(job.id);
        await blocked;
      });
      const first = await due(db, clock);
      const controller = new AbortController();
      let polls = 0;
      let second = 0;
      await a.loop.run(controller.signal, async () => {
        polls += 1;
        if (polls > 1) {
          release();
          controller.abort();
          return;
        }
        clock.advance(HOLD_READ_MS);
        await register(db, clock, KNOWN + 1);
        second = await due(db, clock);
      });
      expect(a.ran).toEqual([first]);
      expect(await getJob(db, first)).toMatchObject({ status: "done", attempts: 1 });
      expect(await getJob(db, second)).toMatchObject({ status: "pending", attempts: 0 });
    }));

  test("the hold is journalled when it starts and when it ends, not on each poll", () =>
    withDb(open, async (db, clock, lines) => {
      const a = await register(db, clock, KNOWN);
      const b = await register(db, clock, KNOWN + 1);
      const id = await due(db, clock);
      await poll(a.loop, clock, 12);
      const started = `job_claim_hold start migration_count=${KNOWN} newer=${KNOWN + 1}`;
      expect(lines).toEqual([started]);
      await stopInstance(db, b.id, clock.now());
      await poll(a.loop, clock);
      expect(a.ran).toEqual([]);
      clock.advance(HOLD_READ_MS);
      await poll(a.loop, clock);
      expect(a.ran).toEqual([id]);
      expect(lines).toEqual([started, `job_claim_hold end migration_count=${KNOWN}`]);
    }));
});
