import { workspaceDispatchPg } from "../../test/fake-workspace";
import { deadlineClock } from "../../test/deadline-clock";
import { cancelOpenJobs } from "./jobs";
import { describe, expect, onTestFinished, test } from "bun:test";
import { sql } from "drizzle-orm";
import { FakeClock, systemClock } from "../core";
import { activeHostOperations, sampleHostOperations } from "../host-operation";
import {
  whileJobSlotReleased,
  enqueueJob,
  insertQueuedItem,
  bindWorkItemRepository,
  JobLoop,
  claimNextJob,
  getJob,
  jobIdleClaimMs,
  listJobs,
  setJournalSink,
  type Db,
  type Q,
  type Steps,
} from "./index";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";

const CLAIM_SQL = 'update "job" set "status" = $1, "attempts" = "job"."attempts" + 1';

function onSql(db: Db, matches: (sql: string, params: unknown[]) => boolean, hook: () => void): Db {
  const watch = <T>(body: (q: Q) => Steps<T>) =>
    function* (q: Q): Steps<T> {
      const steps = body(q);
      let next = steps.next();
      while (!next.done) {
        const step =
          next.value.kind === "transaction"
            ? { ...next.value, body: watch(next.value.body) }
            : next.value;
        const query =
          "query" in step ? (step.query as { toSQL?(): { sql: string; params: unknown[] } }) : {};
        const compiled = query.toSQL?.();
        if (compiled !== undefined && matches(compiled.sql, compiled.params)) hook();
        let value: unknown;
        try {
          value = yield step;
        } catch (error) {
          next = steps.throw(error);
          continue;
        }
        next = steps.next(value);
      }
      return next.value;
    };
  return { ...db, run: (body) => db.run(watch(body)) } as Db;
}

function onClaim(db: Db, hook: () => void): Db {
  return onSql(db, (text) => text.startsWith(CLAIM_SQL), hook);
}

function failNextClaim(db: Db): { db: Db; failNext(): void } {
  let fail = false;
  return {
    db: onClaim(db, () => {
      if (!fail) return;
      fail = false;
      throw new Error("database is locked");
    }),
    failNext() {
      fail = true;
    },
  };
}

describe("job loop", () => {
  test("a claimed unknown queue is cancelled once, including recurring jobs", async () => {
    const clock = new FakeClock(1000);
    const { db, close } = await tempStore();
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      const loop = new JobLoop(db, clock);
      for (const recurringEveryMs of [undefined, 100]) {
        const id = await enqueueJob(db, {
          queue: "removed",
          recurringEveryMs,
          now: clock.now(),
        });
        await loop.tick(["removed"]);
        expect(await getJob(db, id)).toMatchObject({
          status: "cancelled",
          lastError: "No handler for removed",
          finishedAt: clock.now(),
          lockedBy: null,
          lockedUntil: null,
          attempts: 1,
        });
      }
      clock.advance(100_000);
      expect(await loop.tick(["removed"])).toBeNull();
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => line.includes("removed cancelled: No handler"))).toBe(true);
    } finally {
      restore();
      await close();
    }
  });

  test("startup removes unknown recurring definitions after handlers are registered", async () => {
    for (const registered of [false, true]) {
      const { db, close } = await tempStore();
      const clock = new FakeClock(1000);
      const removed = await enqueueJob(db, {
        queue: "removed",
        recurringEveryMs: 100,
        now: 2000,
      });
      const oneShot = await enqueueJob(db, { queue: "other", now: 2000 });
      const known = registered
        ? await enqueueJob(db, { queue: "work", recurringEveryMs: 100, now: 2000 })
        : null;
      const lines: string[] = [];
      const restore = setJournalSink((line) => lines.push(line));
      try {
        const loop = new JobLoop(db, clock);
        if (registered) loop.register("work", () => {});
        const controller = new AbortController();
        controller.abort();
        await loop.run(controller.signal);
        expect(await getJob(db, removed)).toBeNull();
        expect((await getJob(db, oneShot))?.status).toBe("pending");
        if (known !== null) expect((await getJob(db, known))?.status).toBe("pending");
        expect(lines).toEqual([
          `job ${removed} removed recurring definition removed: No handler for removed`,
        ]);
      } finally {
        restore();
        await close();
      }
    }
  });

  test("polls until a timer row is due", async () => {
    const clock = new FakeClock(0);
    const { db, close } = await tempStore();
    onTestFinished(close);
    const loop = new JobLoop(db, clock, { pollMs: 100 });
    const handled: string[] = [];
    loop.register("work", (job) => {
      handled.push(job.queue);
    });
    await enqueueJob(db, { queue: "later", runAt: 10_000, now: clock.now() });
    await enqueueJob(db, { queue: "work", runAt: 500, now: clock.now() });
    const controller = new AbortController();
    let steps = 0;
    await loop.run(controller.signal, async () => {
      clock.advance(100);
      steps += 1;
      if (handled.length > 0 || steps > 20) controller.abort();
    });
    expect(handled).toEqual(["work"]);
    expect((await listJobs(db)).find((job) => job.queue === "later")?.status).toBe("pending");
  });

  test("a thrown handler is retried and then failed", async () => {
    const clock = new FakeClock(0);
    const { db, close } = await tempStore();
    onTestFinished(close);
    const loop = new JobLoop(db, clock, { backoffBaseMs: 50 });
    loop.register("work", () => {
      throw new Error("boom");
    });
    await enqueueJob(db, { queue: "work", maxAttempts: 2, now: clock.now() });
    await loop.tick();
    expect((await listJobs(db))[0]?.status).toBe("pending");
    clock.advance(50);
    await loop.tick();
    expect((await listJobs(db))[0]?.status).toBe("dead");
  });
});

for (const scenario of ["reclaimed", "cancelled"] as const) {
  test(`job context aborts a ${scenario} handler without changing its replacement`, async () => {
    const clock = new FakeClock(1000);
    const { db, close } = await tempStore();
    const loop = new JobLoop(db, clock);
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    let finish!: () => void;
    const blocked = new Promise<void>((r) => (finish = r));
    let context!: import("./loop").JobContext;
    loop.register("work", async (_job, authority) => {
      context = authority;
      entered();
      await blocked;
      authority.signal.throwIfAborted();
    });
    const id = await enqueueJob(db, {
      queue: "work",
      payload: { itemId: "item" },
      now: clock.now(),
    });
    const running = loop.tick();
    await started;
    if (scenario === "reclaimed") {
      clock.advance(30001);
      expect(
        (
          await claimNextJob(db, {
            workerId: "job-loop",
            queues: ["work"],
            now: clock.now(),
          })
        )?.id,
      ).toBe(id);
    } else await cancelOpenJobs(db, { itemId: "item", reason: "cancelled", now: clock.now() });
    const replacement = await getJob(db, id);
    expect(await context.isCurrent()).toBe(false);
    expect(context.signal.aborted).toBe(true);
    expect(await context.extendLease()).toBe(false);
    finish();
    await running;
    expect(await getJob(db, id)).toEqual(replacement);
    await close();
  });
}

test("a long handler renews its claim while other workers poll", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1000);
  const loop = new JobLoop(db, clock, { leaseMs: 90 });
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  let finish!: () => void;
  const blocked = new Promise<void>((r) => (finish = r));
  loop.register("work", async () => {
    entered();
    await blocked;
  });
  const id = await enqueueJob(db, { queue: "work", now: clock.now() });
  const running = loop.tick();
  await started;
  for (let i = 0; i < 6; i++) {
    clock.advance(30);
    await Bun.sleep(40);
    expect(await claimNextJob(db, { queues: ["work"], now: clock.now() })).toBeNull();
  }
  expect((await getJob(db, id))?.attempts).toBe(1);
  finish();
  await running;
  expect((await getJob(db, id))?.status).toBe("done");
  await close();
});

test("a renewal after a pause keeps the job when nobody claimed it in the meantime", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1000);
  const loop = new JobLoop(db, clock);
  let context!: import("./loop").JobContext;
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  let finish!: () => void;
  const blocked = new Promise<void>((r) => (finish = r));
  loop.register("work", async (_job, authority) => {
    context = authority;
    entered();
    await blocked;
    authority.signal.throwIfAborted();
  });
  const id = await enqueueJob(db, { queue: "work", now: clock.now() });
  const running = loop.tick();
  await started;
  clock.advance(45_000);
  expect(await context.isCurrent()).toBe(true);
  expect(await context.extendLease()).toBe(true);
  expect(
    await claimNextJob(db, { workerId: "other", queues: ["work"], now: clock.now() }),
  ).toBeNull();
  finish();
  await running;
  expect(await getJob(db, id)).toMatchObject({ status: "done", attempts: 1 });
  await close();
});

test("an idle loop claims once per ceiling and sleeps until the earliest run_at", async () => {
  const clock = new FakeClock(0);
  const { db, close } = await tempStore();
  const seen: number[] = [];
  const claims: number[] = [];
  const observed = onClaim(db, () => claims.push(clock.now()));
  const loop = new JobLoop(observed, clock, { pollMs: 1_000 });
  loop.register("work", () => {
    seen.push(clock.now());
  });
  await enqueueJob(db, { queue: "work", runAt: 2_500, now: 0 });
  const requested: number[] = [];
  const controller = new AbortController();
  await loop.run(controller.signal, async (ms) => {
    requested.push(ms);
    clock.advance(ms);
    if (seen.length > 0 || requested.length > 4) controller.abort();
  });
  expect(seen).toEqual([2_500]);
  expect(claims.filter((at) => at < 2_500)).toEqual([0, 1_000, 2_000]);
  expect(requested.slice(0, 3)).toEqual([1_000, 1_000, 500]);
  expect(claims).toContain(2_500);
  await close();
});

test("a job enqueued through another handle on the same database wakes an idle loop", async () => {
  const { db, close } = await tempStore();
  const orm = new Proxy(db.orm, {
    get: (target, key) => (key === "$client" ? {} : Reflect.get(target, key, target)),
  });
  const unlistened: Db = { ...db, orm };
  const loop = new JobLoop({ ...unlistened }, systemClock, { pollMs: 60_000 });
  let started = false;
  loop.register("work", () => {
    started = true;
  });
  let sleeping = false;
  const controller = new AbortController();
  const running = loop.run(controller.signal, (_ms, signal) => {
    sleeping = true;
    return new Promise((resolve) => signal?.addEventListener("abort", () => resolve()));
  });
  await waitFor(() => sleeping, { what: "the loop to sleep" });
  await enqueueJob(unlistened, { queue: "work", now: Date.now() });
  await waitFor(() => started, { what: "the enqueued job to start" });
  controller.abort();
  await running;
  await close();
});

test("a job enqueued after the loop read its next run time wakes it before the poll", async () => {
  const { db, close } = await tempStore();
  let armed = true;
  const store = {
    ...db,
    run: async <T>(body: (q: Q) => Steps<T>) => {
      let readNextRunAt = false;
      const result = await db.run(function* (q: Q): Steps<T> {
        const steps = body(q);
        let next = steps.next();
        while (!next.done) {
          const step = next.value;
          const query = "query" in step ? (step.query as { toSQL?(): { sql: string } }) : {};
          if (query.toSQL?.().sql.includes("MIN(")) readNextRunAt = true;
          next = steps.next(yield step);
        }
        return next.value;
      });
      if (readNextRunAt && armed) {
        armed = false;
        await enqueueJob(db, { queue: "work", now: Date.now() });
      }
      return result;
    },
  } as Db;
  const loop = new JobLoop(store, systemClock, { pollMs: 60_000 });
  let started = false;
  loop.register("work", () => {
    started = true;
  });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  for (let attempt = 0; attempt < 200; attempt++) {
    if (started) break;
    await Bun.sleep(5);
  }
  expect(armed).toBe(false);
  expect(started).toBe(true);
  controller.abort();
  await running;
  await close();
});

test("the job loop backstop is 10 s with LISTEN and 1 s without it", async () => {
  const { db, close } = await tempStore();
  expect(jobIdleClaimMs(db)).toBe(10_000);
  const unlistened = { orm: { $client: {} } } as unknown as Db;
  expect(jobIdleClaimMs(unlistened)).toBe(1_000);
  await close();
});

async function eventually(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await Bun.sleep(10);
  }
}

test("a job enqueued while the loop sleeps starts without waiting for the poll", async () => {
  const { db, close } = await tempStore();
  const loop = new JobLoop(db, systemClock, { pollMs: 60_000 });
  let started = false;
  loop.register("work", () => {
    started = true;
  });
  let sleeps = 0;
  const untilAborted = (_ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      sleeps += 1;
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  const controller = new AbortController();
  const running = loop.run(controller.signal, untilAborted);
  await eventually(() => sleeps > 0);
  expect(sleeps).toBe(1);
  await enqueueJob(db, { queue: "work", now: Date.now() });
  await eventually(() => started);
  expect(started).toBe(true);
  controller.abort();
  await running;
  await close();
});

type Listens = { listen(...args: unknown[]): Promise<unknown> };

function listenClient(db: Db): Listens {
  const client = (db.orm as unknown as { $client: Listens }).$client;
  const original = client.listen;
  onTestFinished(() => {
    client.listen = original;
  });
  return client;
}

function watchListen(db: Db): { listening(): boolean } {
  const client = listenClient(db);
  const listen = client.listen.bind(client);
  let listening = false;
  client.listen = async (...args) => {
    const handle = await listen(...args);
    listening = true;
    return handle;
  };
  return { listening: () => listening };
}

async function sleepingLoop(db: Db, ready: () => boolean) {
  const loop = new JobLoop(db, systemClock, { pollMs: 60_000 });
  let started = false;
  loop.register("work", () => {
    started = true;
  });
  let sleeps = 0;
  const untilAborted = (_ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      sleeps += 1;
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  const controller = new AbortController();
  const running = loop.run(controller.signal, untilAborted);
  await eventually(() => ready() && sleeps > 0);
  return {
    started: () => started,
    stop: async () => {
      controller.abort();
      await running;
    },
  };
}

test("a job inserted by raw SQL while the loop sleeps starts without waiting for the poll", async () => {
  const { db, close } = await tempStore();
  const watch = watchListen(db);
  const loop = await sleepingLoop(db, watch.listening);
  const now = Date.now();
  await db.orm.execute(
    sql`insert into job (queue, run_at, created_at) values ('work', ${now}, ${now})`,
  );
  await eventually(loop.started);
  expect(loop.started()).toBe(true);
  await loop.stop();
  await close();
});

test("a job whose run_at moves to now starts without waiting for the poll", async () => {
  const { db, close } = await tempStore();
  const id = await enqueueJob(db, {
    queue: "work",
    now: Date.now(),
    runAt: Date.now() + 3_600_000,
  });
  const watch = watchListen(db);
  const loop = await sleepingLoop(db, watch.listening);
  expect(loop.started()).toBe(false);
  await db.orm.execute(sql`update job set run_at = ${Date.now()} where id = ${id}`);
  await eventually(loop.started);
  expect(loop.started()).toBe(true);
  await loop.stop();
  await close();
});

test("a store whose listen throws still claims on the poll", async () => {
  const { db, close } = await tempStore();
  const client = listenClient(db);
  client.listen = () => Promise.reject(new Error("listen refused"));
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const loop = new JobLoop(db, systemClock, { pollMs: 10 });
  let started = false;
  loop.register("work", () => {
    started = true;
  });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  try {
    await eventually(() => lines.some((line) => line.includes("listen refused")));
    const now = Date.now();
    await db.orm.execute(
      sql`insert into job (queue, run_at, created_at) values ('work', ${now}, ${now})`,
    );
    await eventually(() => started);
    expect(started).toBe(true);
    expect(lines.filter((line) => line.includes("listen refused"))).toHaveLength(1);
  } finally {
    controller.abort();
    await running;
    restore();
    await close();
  }
});

test("a listen that never settles does not hold up stopping the loop", async () => {
  const { db, close } = await tempStore();
  const client = listenClient(db);
  client.listen = () => new Promise(() => {});
  const loop = new JobLoop(db, systemClock, { pollMs: 10 });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  await eventually(() => loop.liveness().polling);
  controller.abort();
  await running;
  await close();
});

test("a claim failure keeps the worker polling and runs the job once", async () => {
  const clock = new FakeClock(1_000);
  const { db: real, close: closeReal } = await tempStore();
  const gate = failNextClaim(real);
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const loop = new JobLoop(gate.db, clock, { pollMs: 10 });
  let runs = 0;
  loop.register("work", () => {
    runs += 1;
  });
  const id = await enqueueJob(real, { queue: "work", now: clock.now() });
  gate.failNext();
  const controller = new AbortController();
  let polls = 0;
  try {
    await loop.run(controller.signal, async () => {
      polls += 1;
      if (runs > 0 || polls > 5) controller.abort();
    });
    expect(lines.join("\n")).toContain("operation=loop.tick.claimNextJob");
    expect(lines.join("\n")).toContain("database is locked");
    expect(runs).toBe(1);
    expect(polls).toBeGreaterThan(0);
    expect(await getJob(real, id)).toMatchObject({ status: "done", attempts: 1 });
    expect(loop.liveness()).toMatchObject({ polling: true, inFlight: 0, workerCount: 1 });
  } finally {
    restore();
    await closeReal();
  }
});

test("a claim failure does not cancel or repeat an in-flight handler", async () => {
  const clock = new FakeClock(1_000);
  const { db: real, close: closeReal } = await tempStore();
  const gate = failNextClaim(real);
  const loop = new JobLoop(gate.db, clock);
  let runs = 0;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => (finish = resolve));
  let context!: import("./loop").JobContext;
  loop.register("work", async (_job, authority) => {
    runs += 1;
    context = authority;
    entered();
    await blocked;
    authority.signal.throwIfAborted();
  });
  const runningId = await enqueueJob(real, { queue: "work", now: clock.now() });
  const running = loop.tick();
  await started;
  expect(loop.liveness().inFlight).toBe(1);
  const waitingId = await enqueueJob(real, { queue: "work", now: clock.now() });
  gate.failNext();
  expect(await loop.tick()).toBeNull();
  expect(context.signal.aborted).toBe(false);
  expect(await getJob(real, runningId)).toMatchObject({ status: "running", attempts: 1 });
  expect(await getJob(real, waitingId)).toMatchObject({ status: "pending", attempts: 0 });
  expect(loop.liveness().inFlight).toBe(1);
  finish();
  await running;
  expect(runs).toBe(1);
  expect(await getJob(real, runningId)).toMatchObject({ status: "done", attempts: 1 });
  await loop.tick();
  expect(await getJob(real, waitingId)).toMatchObject({ status: "done", attempts: 1 });
  await closeReal();
});

test("a failed completion is settled under the claim before the loop stops", async () => {
  const clock = new FakeClock(1_000);
  const { db: real, close } = await tempStore();
  const controller = new AbortController();
  let failures = 0;
  const db = onSql(
    real,
    (text, params) => text.startsWith('update "job" set "status"') && params[0] === "done",
    () => {
      if (controller.signal.aborted) return;
      failures += 1;
      throw new Error("connection reset");
    },
  );
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const loop = new JobLoop(db, clock, { backoffBaseMs: 1, leaseMs: 30 });
    let runs = 0;
    loop.register("work", () => {
      runs += 1;
    });
    const id = await enqueueJob(real, { queue: "work", now: clock.now() });
    await loop.run(controller.signal, async () => {
      await waitFor(() => lines.some((line) => line.includes("operation=loop.tick.settleJob")));
      controller.abort();
    });
    expect(failures).toBeGreaterThan(0);
    expect(runs).toBe(1);
    expect(await getJob(real, id)).toMatchObject({ status: "done", attempts: 1 });
    expect(lines.join("\n")).toContain("connection reset");
    expect(lines.join("\n")).not.toContain("operation=loop.tick.handler");
    clock.advance(10 * 60_000);
    expect(await loop.tick()).toBeNull();
    expect(runs).toBe(1);
  } finally {
    restore();
    await close();
  }
});

test("production run attributes a blocked claim to loop.tick", async () => {
  const clock = new FakeClock();
  const { db, close } = await tempStore();
  const controller = new AbortController();
  let blocked = false;
  const wrapped = {
    ...db,
    run: (body) => {
      if (!blocked && activeHostOperations() === "loop.tick") {
        blocked = true;
        clock.advance(11_000);
      }
      return db.run(body);
    },
  } as Db;
  sampleHostOperations();
  let operation = "idle";
  try {
    const loop = new JobLoop(wrapped, clock);
    loop.register("test", async () => {});
    await loop.run(controller.signal, async () => {
      operation = sampleHostOperations();
      controller.abort();
    });
    expect(operation).toBe("loop.tick");
  } finally {
    controller.abort();
    await close();
  }
});

test.each([
  ["control.hang", undefined],
  ["issue-vm.boat-snapshot", 90 * 60_000],
  ["worktree.sweep", 60 * 60_000],
] as const)(
  "a hung %s handler loses its claim, leaves one journal line and retries",
  async (queue, maxMs) => {
    const limit = maxMs ?? 600_000;
    const { db, close } = await tempStore();
    const { clock, advance, pending } = deadlineClock(limit);
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const blocked = Promise.withResolvers<void>();
    try {
      const loop = new JobLoop(db, clock, { concurrency: 1 });
      const id = await enqueueJob(db, { queue, now: clock.now() });
      const ready = Promise.withResolvers<import("./loop").JobContext>();
      const late = Promise.withResolvers<boolean>();
      let attempts = 0;
      loop.register(
        queue,
        async (_, ctx) => {
          if (++attempts > 1) return;
          await whileJobSlotReleased(() => {
            ready.resolve(ctx);
            return blocked.promise;
          });
          late.resolve(await ctx.isCurrent());
        },
        maxMs,
      );
      const ticking = loop.tick();
      const ctx = await ready.promise;
      expect(pending()).toBe(1);
      advance(limit - 1);
      expect(await ctx.isCurrent()).toBe(true);
      advance(1);
      await ticking;
      expect(ctx.signal.aborted).toBe(true);
      expect(await ctx.extendLease()).toBe(false);
      expect(loop.liveness().inFlight).toBe(0);
      const retry = await getJob(db, id);
      expect(retry?.status).toBe("pending");
      expect(
        lines.filter(
          (line) =>
            line.includes(queue) && line.includes(String(id)) && line.includes(String(limit)),
        ),
      ).toHaveLength(1);
      advance(retry!.runAt - clock.now());
      await loop.tick();
      expect(attempts).toBe(2);
      blocked.resolve();
      expect(await late.promise).toBe(false);
      expect(loop.liveness().inFlight).toBe(0);
      expect(await getJob(db, id)).toMatchObject({ status: "done", attempts: 2 });
    } finally {
      blocked.resolve();
      restore();
      await close();
    }
  },
);

test.each([
  ["item.start", undefined],
  ["run.resume", undefined],
  ["run.reverify", undefined],
  ["github.merge", undefined],
  ["issue-vm.boat-snapshot", 90 * 60_000],
  ["worktree.sweep", 60 * 60_000],
] as const)("slow healthy %s work may outlast the control deadline", async (queue, maxMs) => {
  const { db, close } = await tempStore();
  const { clock, advance, pending } = deadlineClock(600_000, 3_600_000, 5_400_000);
  try {
    const loop = new JobLoop(db, clock);
    if (queue === "item.start") {
      await insertQueuedItem(db, { id: "work", now: 1 });
      await bindWorkItemRepository(db, "work", {
        owner: "owner",
        repo: "repo",
        remoteUrl: "https://example.invalid/repo.git",
      });
      expect(await workspaceDispatchPg(db, { now: clock.now() })).toEqual(["work"]);
    } else await enqueueJob(db, { queue, now: clock.now() });
    const id = (await listJobs(db)).find((job) => job.queue === queue)!.id;
    const ready = Promise.withResolvers<AbortSignal>();
    const finished = Promise.withResolvers<void>();
    loop.register(
      queue,
      async (_, ctx) => {
        ready.resolve(ctx.signal);
        await finished.promise;
      },
      maxMs,
    );
    const tick = loop.tick();
    const signal = await ready.promise;
    advance(queue === "worktree.sweep" ? 3_599_999 : 3_600_000);
    finished.resolve();
    await tick;
    expect(signal.aborted).toBe(false);
    expect(pending()).toBe(maxMs === undefined ? 0 : 1);
    expect((await getJob(db, id))?.status).toBe("done");
  } finally {
    await close();
  }
});
