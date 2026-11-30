import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertRun,
  listItemHolds,
  runnerSlotMoveSteps,
  schedulerRunnerSlots,
  setJournalSink,
  type Db,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const MINUTE = 60_000;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function pinnedToFullRunner(otherFree: boolean, pinned = ["pinned"]) {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace } = await workspaceWithRunners(db);
  const hetzner1 = await pair("hetzner-01", 1, [REPOSITORY]);
  const hetzner2 = await pair("hetzner-02", 1, [REPOSITORY]);
  const work = (runId: string, runnerId: string, ended: boolean) =>
    seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace.id,
        commandId: runId,
        generation: 1,
        runnerFence: 0,
        leaseUntil: ended ? NOW - 1 : NOW + 24 * 60 * MINUTE,
        ...(ended ? { endedAt: NOW - 1, teardownConfirmedAt: NOW - 1 } : {}),
      }),
    );
  const occupy = async (itemId: string, runnerId: string) => {
    await queue(itemId);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, itemId)),
    );
    await work((await insertRun(db, { itemId, now: NOW, status: "active" })).id, runnerId, false);
  };
  await occupy("busy", hetzner1);
  if (!otherFree) await occupy("elsewhere", hetzner2);
  const runs: string[] = [];
  for (const itemId of pinned) {
    await queue(itemId);
    const run = await insertRun(db, { itemId, now: NOW, status: "ended" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, itemId)),
    );
    await work(run.id, hetzner1, true);
    runs.push(run.id);
  }
  const pass = async (now: number, ownerCap?: number) => {
    await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: now }));
    return dispatch(db, {
      now,
      ownerCap: ownerCap ?? null,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) => itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", now }),
    });
  };
  return { db, pass, hetzner1, hetzner2, runId: runs[0]! };
}

const slotMove = (db: Db, itemId = "pinned") => db.run((q) => runnerSlotMoveSteps(q, itemId));
const thoughts = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({ key: q.t.outbox.idempotencyKey })
        .from(q.t.outbox)
        .where(eq(q.t.outbox.op, "activity")),
    ),
  );

test("a pinned item that waited 31 minutes moves to a free runner; at 29 minutes it stays", async () => {
  const { db, pass, hetzner1, hetzner2, runId } = await pinnedToFullRunner(true);
  const journaled: string[] = [];
  const restore = setJournalSink((line) => journaled.push(line));
  try {
    expect(await pass(NOW)).toEqual([]);
    expect(await pass(NOW + 29 * MINUTE)).toEqual([]);
    expect(await slotMove(db)).toBeNull();
    expect((await listItemHolds(db)).find((hold) => hold.itemId === "pinned")?.blockers).toEqual([
      "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
    ]);

    expect(await pass(NOW + 31 * MINUTE)).toEqual(["pinned"]);
  } finally {
    restore();
  }
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + 31 * MINUTE });
  expect(
    (await schedulerRunnerSlots(db, NOW + 31 * MINUTE)).find((row) => row.itemId === "pinned")
      ?.runnerId,
  ).toBe(hetzner2);
  expect(journaled.filter((line) => line.includes("waiting for a slot"))).toEqual([
    "moved pinned from hetzner-01 to hetzner-02 after 31 minutes waiting for a slot",
  ]);
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(1);
});

test("a pinned item with no free runner stays pinned past 30 minutes", async () => {
  const { db, pass } = await pinnedToFullRunner(false);
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 31 * MINUTE)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
  expect((await listItemHolds(db)).find((hold) => hold.itemId === "pinned")?.blockers).toEqual([
    "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
  ]);
});

test("an item moves at most once an hour", async () => {
  const { db, pass, hetzner1, runId } = await pinnedToFullRunner(true);
  const earlier = { runId: "earlier-run", fromRunnerId: hetzner1, movedAt: NOW - 10 * MINUTE };
  await seed(db, (q) => q.orm.insert(q.t.runnerSlotMove).values({ itemId: "pinned", ...earlier }));
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 31 * MINUTE)).toEqual([]);
  expect(await slotMove(db)).toEqual(earlier);

  expect(await pass(NOW + 51 * MINUTE)).toEqual(["pinned"]);
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + 51 * MINUTE });
});

test("two pinned items and one free slot: only the item admitted there moves", async () => {
  const { db, pass, hetzner2 } = await pinnedToFullRunner(true, ["pinned", "second"]);
  expect(await pass(NOW)).toEqual([]);
  const admitted = await pass(NOW + 31 * MINUTE);
  expect(admitted).toHaveLength(1);
  const [moved] = admitted as [string];
  const stayed = moved === "pinned" ? "second" : "pinned";
  expect((await slotMove(db, moved))?.movedAt).toBe(NOW + 31 * MINUTE);
  expect(await slotMove(db, stayed)).toBeNull();
  expect(
    (await schedulerRunnerSlots(db, NOW + 31 * MINUTE)).find((row) => row.itemId === moved)
      ?.runnerId,
  ).toBe(hetzner2);
  expect((await listItemHolds(db)).find((hold) => hold.itemId === stayed)?.blockers).toEqual([
    "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
  ]);
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(1);
});

test("an item a later admission check holds back records and announces no move", async () => {
  const { db, pass } = await pinnedToFullRunner(true);
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 31 * MINUTE, 1)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(0);
});
