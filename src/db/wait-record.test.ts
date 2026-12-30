import { expect, onTestFinished, test } from "bun:test";
import { tempStore } from "../../test/pglite";
import { insertWorkItem } from "../../test/pglite-fixtures";
import {
  applyWorkItemEventSteps,
  dueWaitsSteps,
  itemPhaseSourcesSteps,
  listItemHoldsSteps,
  listWaitsSteps,
  recordWaitSteps,
  saveItemHoldsSteps,
} from "./index";

test("waits age independently until a state change clears both the records and the current interval", async () => {
  const { db, close } = await tempStore();
  onTestFinished(close);
  await insertWorkItem(db, "a");
  await db.transaction(function* (q) {
    yield* recordWaitSteps(
      q,
      { itemId: "a", reason: "capacity", lookAt: 100, deadlineAt: 200, atDeadline: "ask" },
      1,
    );
    yield* recordWaitSteps(q, { itemId: "a", reason: "policy_outage", lookAt: null }, 2);
    yield* saveItemHoldsSteps(q, [{ itemId: "a", reason: "blocked", blockers: ["PAS-1"] }], 3);
    const saved = yield* recordWaitSteps(
      q,
      { itemId: "a", reason: "capacity", line: "Still busy", deadlineAt: 240, atDeadline: "ask" },
      40,
    );
    expect(saved).toMatchObject({ since: 1, lookAt: 100, deadlineAt: 200, line: "Still busy" });
    expect(yield* listItemHoldsSteps(q)).toEqual([
      { itemId: "a", reason: "blocked", blockers: ["PAS-1"] },
    ]);
    expect((yield* itemPhaseSourcesSteps(q, ["a"], 40)).holds.get("a")?.reason).toBe("blocked");
    expect(yield* dueWaitsSteps(q, 99)).toEqual([]);
    expect(yield* dueWaitsSteps(q, 100)).toEqual([saved]);
    yield* applyWorkItemEventSteps(q, "a", "restart", { now: 110 });
    expect((yield* listWaitsSteps(q)).map((w) => w.since)).toEqual([1, 2, 3]);
    yield* applyWorkItemEventSteps(q, "a", "pause", { now: 120 });
    expect(yield* listWaitsSteps(q)).toEqual([]);
    expect(yield* q.one(q.orm.select().from(q.t.itemHoldInterval))).toMatchObject({ endedAt: 120 });
  });
});

test("a running resume keeps its scheduler slot hold until the scheduler releases it", async () => {
  const { db, close } = await tempStore();
  onTestFinished(close);
  await insertWorkItem(db, "running");
  await db.transaction(function* (q) {
    yield* applyWorkItemEventSteps(q, "running", "dispatched", { now: 1 });
    const active = yield* recordWaitSteps(q, { itemId: "running", reason: "capacity" }, 2);
    const hold = { itemId: "running", reason: "slot" as const, blockers: [] };
    yield* saveItemHoldsSteps(q, [hold], 3);
    expect(yield* listItemHoldsSteps(q)).toEqual([hold]);
    expect((yield* itemPhaseSourcesSteps(q, ["running"], 4)).holds.get("running")?.reason).toBe(
      "slot",
    );
    expect(
      (yield* listWaitsSteps(q, ["running"])).find((row) => row.reason === "slot"),
    ).toMatchObject({ itemState: "running", deadlineAt: null });
    yield* saveItemHoldsSteps(q, [], 5);
    expect(yield* listWaitsSteps(q, ["running"])).toEqual([active]);
  });
});
