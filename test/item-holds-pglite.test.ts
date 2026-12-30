import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getItemCandidateSteps,
  itemPhaseSourcesSteps,
  itemWaitSinceSteps,
  keepItemWaitsSteps,
  listItemHoldsSteps,
  listOverlapHoldAgesSteps,
  pruneHoldIntervalsSteps,
  queueWaitSince,
  recordItemCandidateSteps,
  saveItemHolds,
  saveItemHoldsSteps,
  type Db,
  type ItemHold,
} from "../src/db";
import { describePglite, insertWorkItem, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connect(open: () => Promise<PgliteTestDb>, ...items: string[]): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  for (const id of items) await insertWorkItem(handle.db, id);
  return handle.db;
}

describePglite((open) => {
  test("an item's candidate is recorded and replaced", async () => {
    const db = await connect(open, "a");
    expect(await db.run((q) => getItemCandidateSteps(q, "a"))).toBeNull();
    const first = { itemId: "a", sha: "s1", branch: "b1", recordedAt: 1 };
    await db.transaction((q) => recordItemCandidateSteps(q, first, { start: false }));
    expect(await db.run((q) => getItemCandidateSteps(q, "a"))).toEqual(first);
    const second = { itemId: "a", sha: "s2", branch: "b2", recordedAt: 2 };
    await db.transaction((q) => recordItemCandidateSteps(q, second, { start: false }));
    expect(await db.run((q) => getItemCandidateSteps(q, "a"))).toEqual(second);
  });

  test("holds report what changed and keep their files", async () => {
    const db = await connect(open, "a", "b");
    const blocked = { itemId: "a", reason: "blocked" as const, blockers: ["PAS-1"] };
    const overlap = { itemId: "b", reason: "overlap" as const, blockers: ["a"], files: ["x.ts"] };
    expect(await db.run((q) => saveItemHoldsSteps(q, [blocked, overlap]))).toEqual([
      { itemId: "a", held: blocked },
      { itemId: "b", held: overlap },
    ]);
    expect(await db.run((q) => listItemHoldsSteps(q))).toEqual([blocked, overlap]);
    expect(await db.run((q) => saveItemHoldsSteps(q, [blocked, overlap]))).toEqual([]);
    expect(await db.run((q) => saveItemHoldsSteps(q, [overlap]))).toEqual([
      { itemId: "a", held: null },
    ]);
    expect(await db.run((q) => listItemHoldsSteps(q))).toEqual([overlap]);
  });

  test("scheduler holds retain their line and age alongside both display clocks", async () => {
    const holds = [
      { itemId: "a", reason: "blocked", blockers: ["PAS-1", "PAS-2"] },
      { itemId: "b", reason: "project", blockers: [] },
      { itemId: "c", reason: "cap", blockers: [] },
      { itemId: "d", reason: "slot", blockers: ["Waiting for its issue VM to start."] },
      { itemId: "e", reason: "workspace", blockers: [] },
      {
        itemId: "f",
        reason: "overlap",
        blockers: ["PAS-1"],
        files: ["src/main.ts"],
        overlapBlockerId: "a",
      },
      { itemId: "g", reason: "paused", blockers: ["Fix the build first"] },
    ] satisfies ItemHold[];
    const ids = holds.map(({ itemId }) => itemId);
    const db = await connect(open, ...ids);
    await db.run((q) => itemWaitSinceSteps(q, "a", 1, 10));
    await queueWaitSince(db, "a", 1, 20);
    await saveItemHolds(db, holds, 100);
    expect(await saveItemHolds(db, holds, 200)).toEqual([]);
    const rows = await db.run((q) => q.all(q.orm.select().from(q.t.waitRecord)));
    expect(rows).toHaveLength(9);
    expect(
      rows
        .filter((r) => r.since === 100)
        .map((r) => r.line)
        .sort(),
    ).toEqual(
      [
        "blocked by PAS-1, PAS-2",
        "its project has not released it yet",
        "its owner already runs the most tasks at once",
        "Waiting for its issue VM to start.",
        "its workspace is not ready",
        "waiting for PAS-1 to merge (both change main.ts)",
        "Fix the build first",
      ].sort(),
    );
    const phases = await db.run((q) => itemPhaseSourcesSteps(q, ids, 250));
    for (const hold of holds)
      expect(phases.holds.get(hold.itemId)).toEqual({
        reason: hold.reason,
        blockers: hold.blockers,
        since: 100,
      });
    await saveItemHolds(db, [], 300);
    expect(await db.run((q) => listItemHoldsSteps(q))).toEqual([]);
    expect(await db.run((q) => itemWaitSinceSteps(q, "a", 1, 400))).toBe(10);
    expect(await queueWaitSince(db, "a", 1, 400)).toBe(20);
  });

  test("concurrent hold writes in opposite orders both complete", async () => {
    const db = await connect(open, "a", "b", "c");
    const hold = (itemId: string) => ({ itemId, reason: "blocked" as const, blockers: ["PAS-1"] });
    await Promise.all([
      saveItemHolds(db, [hold("a"), hold("b"), hold("c")]),
      saveItemHolds(db, [hold("c"), hold("b"), hold("a")]),
    ]);
    expect(await db.run((q) => listItemHoldsSteps(q))).toEqual([hold("a"), hold("b"), hold("c")]);
  });

  test("an overlap hold age outlives the hold until the item is cancelled", async () => {
    const db = await connect(open, "a", "b");
    const overlap = { itemId: "a", reason: "overlap" as const, blockers: ["b"], files: ["x.ts"] };
    await db.run((q) => saveItemHoldsSteps(q, [overlap], 100));
    await db.run((q) => saveItemHoldsSteps(q, [{ ...overlap, blockers: ["c"] }], 200));
    expect(await db.run((q) => listOverlapHoldAgesSteps(q))).toEqual(new Map([["a", 100]]));
    expect(await db.run((q) => saveItemHoldsSteps(q, [], 300))).toEqual([
      { itemId: "a", held: null },
    ]);
    expect(await db.run((q) => listItemHoldsSteps(q))).toEqual([]);
    expect(await db.run((q) => saveItemHoldsSteps(q, [], 400))).toEqual([]);
    await db.run((q) => pruneHoldIntervalsSteps(q, 450));
    await db.run((q) => saveItemHoldsSteps(q, [{ ...overlap, reason: "slot", blockers: [] }], 500));
    await db.run((q) => saveItemHoldsSteps(q, [overlap], 600));
    expect(await db.run((q) => listOverlapHoldAgesSteps(q))).toEqual(new Map([["a", 100]]));
    await db.run((q) => saveItemHoldsSteps(q, [], 700));
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "a")),
      ),
    );
    await db.run((q) => saveItemHoldsSteps(q, [], 800));
    expect(await db.run((q) => listOverlapHoldAgesSteps(q))).toEqual(new Map());
  });

  test("a wait starts again only for a new version, and kept items keep theirs", async () => {
    const db = await connect(open, "a", "b");
    expect(await db.run((q) => itemWaitSinceSteps(q, "a", 1, 100))).toBe(100);
    expect(await db.run((q) => itemWaitSinceSteps(q, "a", 1, 200))).toBe(100);
    expect(await db.run((q) => itemWaitSinceSteps(q, "a", 2, 300))).toBe(300);
    expect(await db.run((q) => itemWaitSinceSteps(q, "b", 1, 400))).toBe(400);
    await db.run((q) => keepItemWaitsSteps(q, ["b"]));
    expect(await db.run((q) => itemWaitSinceSteps(q, "a", 2, 500))).toBe(500);
    expect(await db.run((q) => itemWaitSinceSteps(q, "b", 1, 500))).toBe(400);
    await db.run((q) => keepItemWaitsSteps(q, []));
    expect(await db.run((q) => itemWaitSinceSteps(q, "b", 1, 600))).toBe(600);
  });
});
