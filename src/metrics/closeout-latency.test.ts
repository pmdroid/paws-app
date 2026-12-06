import { afterEach, expect, test } from "bun:test";
import { tempStore } from "../../test/pglite";
import { insertWorkItemSteps } from "../../test/pglite-fixtures";
import { readCloseoutLatency } from "./index";

const MINUTE = 60_000;
const WINDOW = { from: 0, to: 10 * MINUTE, now: 10 * MINUTE };
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function history(events: [string, number][]) {
  const { db, close } = await tempStore();
  closers.push(close);
  await db.run(function* (q) {
    yield* insertWorkItemSteps(q, "item", 0);
    yield* q.exec(
      q.orm.insert(q.t.workItemEvent).values(
        events.map(([event, minute], index) => ({
          itemId: "item",
          version: index + 1,
          at: minute * MINUTE,
          fromState: "verifying",
          toState: "verifying",
          event,
        })),
      ),
    );
  });
  return db;
}

test("measures two minutes from turn end to acceptance", async () => {
  const db = await history([
    ["turn_ended", 0],
    ["closeout_accepted", 2],
  ]);
  expect(await readCloseoutLatency(db, WINDOW)).toEqual({
    count: 1,
    p50Ms: 2 * MINUTE,
    p95Ms: 2 * MINUTE,
    overheadP50Ms: 2 * MINUTE,
    checkP50Ms: 0,
    open: [],
  });
});

test.each(["restart", "blocking_question", "cancel", "run_failed"])(
  "%s ends an episode before acceptance",
  async (event) => {
    const db = await history([
      ["turn_ended", 0],
      [event, 0],
      ["closeout_accepted", 2],
    ]);
    expect(await readCloseoutLatency(db, WINDOW)).toEqual({
      count: 0,
      p50Ms: null,
      p95Ms: null,
      overheadP50Ms: null,
      checkP50Ms: null,
      open: [],
    });
  },
);

test("measures both turns of the same item and ignores repeated acceptance", async () => {
  const db = await history([
    ["turn_ended", 0],
    ["closeout_accepted", 2],
    ["closeout_accepted", 3],
    ["turn_ended", 4],
    ["closeout_accepted", 8],
  ]);
  expect(await readCloseoutLatency(db, WINDOW)).toEqual({
    count: 2,
    p50Ms: 3 * MINUTE,
    p95Ms: 3.9 * MINUTE,
    overheadP50Ms: 3 * MINUTE,
    checkP50Ms: 0,
    open: [],
  });
});

test("ages a pending episode at the window end, before a later acceptance", async () => {
  const db = await history([
    ["turn_ended", 1],
    ["closeout_accepted", 10],
  ]);
  const result = await readCloseoutLatency(db, { ...WINDOW, from: 2 * MINUTE });
  expect(result.count).toBe(0);
  expect(result.open).toEqual([
    {
      itemId: "item",
      eventId: expect.any(Number),
      turnEndedAt: MINUTE,
      ageMs: 9 * MINUTE,
      executing: false,
    },
  ]);
});

test("counts an episode crossing the window start by acceptance time", async () => {
  const db = await history([
    ["turn_ended", 0],
    ["closeout_accepted", 2],
  ]);
  const result = await readCloseoutLatency(db, { ...WINDOW, from: 2 * MINUTE });
  expect(result.count).toBe(1);
  expect(result.p50Ms).toBe(2 * MINUTE);
});
