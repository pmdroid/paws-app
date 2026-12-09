import { expect, test } from "bun:test";
import { sharedMono } from "../core";
import { accrueAwake, beginImplementRun, getWorkItem, insertQueuedItem } from "./index";
import { tempStore } from "../../test/pglite";

const MINUTE = 60_000;
const T0 = 1_796_000_000_000;
const older = T0;
const younger = T0 + 226 * MINUTE;
const monoOf = (processStart: number, wall: number) =>
  sharedMono(processStart, wall - processStart);

for (const [first, second] of [
  [older, younger],
  [younger, older],
] as const) {
  test(`accruals from processes started ${first === older ? "older then younger" : "younger then older"} count only the real time between them`, async () => {
    const { db, close } = await tempStore();
    const wall = T0 + 300 * MINUTE;
    const item = await insertQueuedItem(db, { maxAwakeMs: 600 * MINUTE, now: wall });
    await beginImplementRun(db, item.id, wall);
    await accrueAwake(db, item.id, monoOf(first, wall), wall, undefined, true);
    await accrueAwake(db, item.id, monoOf(second, wall + MINUTE), wall + MINUTE, undefined, true);
    const stored = (await getWorkItem(db, item.id))!;
    expect(stored.implementMs).toBe(MINUTE);
    expect(stored.awakeMs).toBe(MINUTE);
    await close();
  });
}

test("a baseline from a process still on the process-relative clock resets instead of counting", async () => {
  const { db, close } = await tempStore();
  const wall = T0 + 300 * MINUTE;
  const item = await insertQueuedItem(db, { maxAwakeMs: 600 * MINUTE, now: wall });
  await beginImplementRun(db, item.id, wall);
  await accrueAwake(db, item.id, 74 * MINUTE, wall, undefined, true);
  await accrueAwake(db, item.id, monoOf(younger, wall + MINUTE), wall + MINUTE, undefined, true);
  await accrueAwake(
    db,
    item.id,
    monoOf(older, wall + 2 * MINUTE),
    wall + 2 * MINUTE,
    undefined,
    true,
  );
  expect((await getWorkItem(db, item.id))!.implementMs).toBe(MINUTE);
  await close();
});
