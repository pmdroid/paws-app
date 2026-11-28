import { afterEach, expect, test } from "bun:test";
import { holdIntervalsSteps, saveItemHoldsSteps, type Db } from "../src/db";
import { createMetricsRecorder, flushMetrics } from "../src/metrics";
import { describePglite, insertWorkItem, type PgliteTestDb } from "./pglite-fixtures";

const DAY = 24 * 60 * 60_000;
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

const all = { from: 0, to: 10 ** 15 };

describePglite((open) => {
  test("holding, changing the blocker and releasing leaves two closed intervals", async () => {
    const db = await connect(open, "a");
    const hold = { itemId: "a", reason: "overlap" as const, blockers: ["b"], files: ["x.ts"] };
    await db.transaction((q) => saveItemHoldsSteps(q, [hold], 100));
    await db.transaction((q) => saveItemHoldsSteps(q, [hold], 150));
    await db.transaction((q) => saveItemHoldsSteps(q, [{ ...hold, files: ["y.ts"] }], 160));
    await db.transaction((q) => saveItemHoldsSteps(q, [{ ...hold, blockers: ["c"] }], 200));
    await db.transaction((q) => saveItemHoldsSteps(q, [{ ...hold, blockers: ["c"] }], 250));
    await db.transaction((q) => saveItemHoldsSteps(q, [], 300));
    await db.transaction((q) => saveItemHoldsSteps(q, [], 350));
    const rows = await db.run((q) => holdIntervalsSteps(q, all));
    expect(rows.map(({ id: _, ...row }) => row)).toEqual([
      {
        itemId: "a",
        reason: "overlap",
        blockers: ["b"],
        files: ["x.ts"],
        startedAt: 100,
        endedAt: 200,
        open: false,
      },
      {
        itemId: "a",
        reason: "overlap",
        blockers: ["c"],
        files: ["x.ts"],
        startedAt: 200,
        endedAt: 300,
        open: false,
      },
    ]);
  });

  test("the read clips intervals to the window and filters by repository", async () => {
    const db = await connect(open, "a", "b");
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workItemRepository)
          .values({ itemId: "a", owner: "acme", repo: "app", remoteUrl: "https://x" }),
      ),
    );
    const held = (itemId: string) => ({ itemId, reason: "blocked" as const, blockers: ["PAS-1"] });
    await db.transaction((q) => saveItemHoldsSteps(q, [held("a")], 100));
    await db.transaction((q) => saveItemHoldsSteps(q, [held("a"), held("b")], 500));
    await db.transaction((q) => saveItemHoldsSteps(q, [held("b")], 600));
    const window = { from: 200, to: 550 };
    const clipped = await db.run((q) => holdIntervalsSteps(q, window));
    expect(clipped.map((row) => [row.itemId, row.startedAt, row.endedAt, row.open])).toEqual([
      ["a", 200, 550, false],
      ["b", 500, 550, true],
    ]);
    const scoped = await db.run((q) =>
      holdIntervalsSteps(q, { ...window, repository: "acme/app" }),
    );
    expect(scoped.map((row) => row.itemId)).toEqual(["a"]);
    expect(await db.run((q) => holdIntervalsSteps(q, { from: 0, to: 100 }))).toEqual([]);
    expect(await db.run((q) => holdIntervalsSteps(q, { from: 600, to: 700 }))).toHaveLength(1);
  });

  test("the metrics flush prunes only intervals that ended more than 30 days ago", async () => {
    const db = await connect(open, "a", "b", "c");
    const now = 100 * DAY;
    const held = (itemId: string) => ({ itemId, reason: "cap" as const, blockers: [] });
    await db.transaction((q) => saveItemHoldsSteps(q, [held("a"), held("b"), held("c")], 0));
    await db.transaction((q) => saveItemHoldsSteps(q, [held("b"), held("c")], now - 31 * DAY));
    await db.transaction((q) => saveItemHoldsSteps(q, [held("c")], now - 29 * DAY));
    await flushMetrics(db, { recorder: createMetricsRecorder({ now: () => now }), now });
    const rows = await db.run((q) => holdIntervalsSteps(q, all));
    expect(rows.map((row) => [row.itemId, row.open])).toEqual([
      ["b", false],
      ["c", true],
    ]);
  });
});
