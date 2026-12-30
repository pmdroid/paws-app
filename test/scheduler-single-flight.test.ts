import { deadlineClock } from "./deadline-clock";
import { workspaceAdmission } from "./fake-workspace";
import { expect, test } from "bun:test";
import { JobLoop, insertQueuedItem } from "../src/db";
import { createAdmission, dispatch, registerScheduler, type ItemAdmission } from "../src/scheduler";
import { tempStore } from "./pglite";

function countingAdmission(db: Parameters<typeof createAdmission>[0]["db"]) {
  const base = createAdmission({ db });
  const seen = { passes: 0 };
  const admission: ItemAdmission = {
    ...base,
    steps: {
      ...base.steps,
      canStart: function* (q, itemId) {
        seen.passes += 1;
        return yield* base.steps.canStart(q, itemId);
      },
    },
  };
  return { admission, seen };
}

const started = () => new Promise((resolve) => setTimeout(resolve, 0));

test("calls made before a pass starts share that pass", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "only", now: 1 });
    const { admission, seen } = countingAdmission(db);
    const results = await Promise.all([1, 2, 3].map(() => dispatch(db, { now: 1000, admission })));
    expect(seen.passes).toBe(1);
    expect(results[0]).toBe(results[1]);
    expect(results[1]).toBe(results[2]);
  } finally {
    await close();
  }
});

test("calls made during a running pass fold into one follow-up pass", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "only", now: 1 });
    const { admission, seen } = countingAdmission(db);
    const first = dispatch(db, { now: 1000, admission });
    await started();
    const later = [1, 2, 3].map(() => dispatch(db, { now: 1000, admission }));
    expect(later[0]).toBe(later[2]);
    await Promise.all([first, ...later]);
    expect(seen.passes).toBe(2);
    await dispatch(db, { now: 1001, admission });
    expect(seen.passes).toBe(3);
  } finally {
    await close();
  }
});

test("a failed pass doesn't block the passes queued after it", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "only", now: 1 });
    const base = createAdmission({ db });
    let fail = true;
    const admission: ItemAdmission = {
      ...base,
      steps: {
        ...base.steps,
        canStart: function* (q, itemId) {
          if (fail) {
            fail = false;
            throw new Error("pass failed");
          }
          return yield* base.steps.canStart(q, itemId);
        },
      },
    };
    const first = dispatch(db, { now: 1000, admission });
    await started();
    const second = dispatch(db, { now: 1000, admission });
    await expect(first).rejects.toThrow("pass failed");
    expect(Array.isArray(await second)).toBe(true);
    expect(fail).toBe(false);
  } finally {
    await close();
  }
});

test.each(["onWaiting", "onRunnerSetup", "onWaits"])(
  "an expired %s callback releases the next pass",
  async (hook) => {
    const { db, close } = await tempStore();
    const timer = deadlineClock(600_000);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let stale = false;
    const first = dispatch(db, {
      now: 1000,
      onRunnerHostRefusals: () => {
        stale = true;
      },
      [hook]: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
    try {
      await entered.promise;
      await insertQueuedItem(db, { id: "next", now: 1 });
      const next = dispatch(db, { now: 1001, admission: workspaceAdmission(db) });
      timer.advance(599_999);
      expect(timer.pending()).toBe(1);
      timer.advance(1);
      await expect(first).rejects.toThrow("Timed out");
      expect(await next).toEqual(["next"]);
      gate.resolve();
      await dispatch(db, { now: 1002 });
      expect(stale).toBe(false);
    } finally {
      gate.resolve();
      await close();
    }
  },
);

test("a slow healthy scheduler callback finishes before the deadline", async () => {
  const { db, close } = await tempStore();
  try {
    const timer = deadlineClock(600_000);
    let completed = false;
    await dispatch(db, {
      onWaiting: () => {
        timer.advance(599_999);
      },
      onWaits: () => {
        completed = true;
      },
    });
    expect(completed).toBe(true);
  } finally {
    await close();
  }
});

test("the scheduler job cancels a stalled pass before the following admission", async () => {
  const { db, close } = await tempStore();
  const timer = deadlineClock(600_000);
  const jobs = new JobLoop(db, timer.clock);
  const entered = Promise.withResolvers<AbortSignal>();
  const blocked = Promise.withResolvers<void>();
  try {
    await registerScheduler(
      jobs,
      async (signal) => {
        await dispatch(db, {
          signal,
          onWaiting: () => {
            entered.resolve(signal);
            return blocked.promise;
          },
        });
      },
      timer.clock.now(),
    );
    const tick = jobs.tick();
    const signal = await entered.promise;
    await insertQueuedItem(db, { id: "next", now: 1 });
    const next = dispatch(db, { admission: workspaceAdmission(db) });
    expect(timer.pending()).toBe(1);
    timer.advance(600_000);
    await tick;
    expect(signal.aborted).toBe(true);
    expect(await next).toEqual(["next"]);
  } finally {
    blocked.resolve();
    await close();
  }
});
