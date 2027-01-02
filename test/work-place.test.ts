import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  isAt,
  PLACES,
  placeOf,
  saidOf,
  whereOf,
  WORK_ITEM_STATES,
  WORK_STEPS,
  workAtPlace,
  type Where,
  type WorkItemState,
} from "../src/core";
import { insertQueuedItem, type Db } from "../src/db";
import { isAtSql, workAt } from "../src/db/work-at";
import { tempStore } from "./pglite";
import { walkTo, WORK_PLACES } from "./place-work";

/* Invariant: What each old word of the work means now. Written out, so that a change of the code can't change it. */
const MEANS: Record<WorkItemState, Where> = {
  planning: "start",
  proposed: "start",
  queued: "slot",
  running: "agent",
  recovering: "interrupted",
  verifying: "closeout",
  merge_queue: "delivery",
  awaiting_input: "answer",
  paused: "resume",
  failed: "retry",
  manual: "retry",
  completed: "finished",
  merged: "merged",
  cancelled: "cancelled",
};
const LEGAL = WORK_PLACES.map((one) => ({ ...one, where: MEANS[one.state] }));

let store: { db: Db; close(): Promise<void> };
beforeAll(async () => void (store = await tempStore()));
afterAll(() => store.close());

async function placed(state: WorkItemState, step: (typeof LEGAL)[number]["step"]) {
  const { db } = store;
  const { id } = await insertQueuedItem(db, { id: `${state}-${step}` });
  await walkTo(db, id, state, step);
  return id;
}

test("the table has all fourteen old words and all four steps", () => {
  expect(new Set(LEGAL.map((one) => one.state))).toEqual(new Set(WORK_ITEM_STATES));
  expect(new Set(LEGAL.map((one) => one.step))).toEqual(new Set([null, ...WORK_STEPS]));
});

describe("code names the place of work", () => {
  test.each(LEGAL)("$state at $step is $where", ({ state, step, where }) => {
    const work = workAtPlace({ state, step });
    expect(whereOf(work)).toBe(where);
    expect(placeOf({ ...work.at, ...saidOf(work) })).toBe(where);
    expect(PLACES.filter((place) => isAt(work, place))).toEqual([where]);
  });
});

test("the database names the same place, alone and with every other", async () => {
  const { db } = store;
  const works = new Map<string, (typeof LEGAL)[number]>();
  for (const one of LEGAL) works.set(await placed(one.state, one.step), one);

  const read = await db.run((q) => {
    const { workItem } = q.t;
    return q.all(
      q.orm.select({ id: workItem.id, state: workItem.state, at: workAt(q) }).from(workItem),
    );
  });
  expect(read).toHaveLength(LEGAL.length);
  for (const { id, state, at } of read) {
    const one = works.get(id)!;
    expect([one, whereOf({ state: state as WorkItemState, at })]).toEqual([one, one.where]);
    if (at) expect([one, at.step]).toEqual([one, one.step!]);
  }

  for (const place of PLACES)
    for (const other of PLACES) {
      const found = await db.run((q) => {
        const { workItem } = q.t;
        return q.all(
          q.orm
            .select({ id: workItem.id })
            .from(workItem)
            .where(isAtSql(q, workItem, place, other)),
        );
      });
      const expected = [...works].filter(([, one]) => [place, other].includes(one.where));
      expect([place, other, found.map((row) => row.id).sort()]).toEqual([
        place,
        other,
        expected.map(([id]) => id).sort(),
      ]);
    }
});
