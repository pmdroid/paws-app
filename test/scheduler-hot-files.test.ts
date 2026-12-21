import { expect, test } from "bun:test";
import {
  hotFiles,
  insertQueuedItem,
  listItemHolds,
  listOverlapHoldAgesSteps,
  putWorkspaceUser,
  recordConfirmedRemoteMerge,
  recordRebaseReturn,
  setJournalSink,
  syncSteps,
  type Db,
  type ItemRunnerVerdicts,
  type Q,
} from "../src/db";
import { sql, type SQL } from "drizzle-orm";
import { workspaceDispatchPg } from "./fake-workspace";
import { saveChangedPaths } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { workspaceWithRunners } from "./runner-slot-fixture";

const NOW = 30 * 24 * 60 * 60 * 1000;
const PROVIDER = "src/dashboard/src/live/provider.ts";
const DAY = 24 * 60 * 60 * 1000;
const ONCE = { conflicts: 1, days: 7 };

const workspaceDispatch = (db: Db, options: Parameters<typeof workspaceDispatchPg>[1]) =>
  workspaceDispatchPg(db, { conflictProne: ONCE, ...options });

const exec = (db: Db, query: SQL) => db.run((q) => q.exec(q.orm.execute(query)));

async function item(
  db: Db,
  id: string,
  paths: readonly string[] | null,
  now = 1,
  owner = "owner",
): Promise<void> {
  await insertQueuedItem(db, { id, now });
  await exec(
    db,
    sql`INSERT INTO work_item_repository(item_id,owner,repo,remote_url) VALUES(${id},${owner},'repo',${`https://github.com/${owner}/repo.git`})`,
  );
  if (paths)
    await saveChangedPaths(db, {
      itemId: id,
      head: `head-${id}`,
      paths,
      recordedAt: now,
    });
}

/** An earlier item that went back to the agent for a merge-queue conflict in `files`. */
async function conflicted(
  db: Db,
  files: readonly string[] | null,
  at = NOW - 60_000,
  owner = "owner",
): Promise<void> {
  const earlier = owner === "owner" ? "earlier" : `earlier-${owner}`;
  await item(db, earlier, null, 1, owner);
  await exec(db, sql`UPDATE work_item SET state='merged' WHERE id=${earlier}`);
  const returns = await db.run((q) => q.all(q.orm.select().from(q.t.rebaseReturn)));
  await recordRebaseReturn(db, {
    itemId: earlier,
    jobId: 9000 + returns.length,
    candidate: `head-${earlier}`,
    reason: "merge",
    files,
    recordedAt: at,
  });
}

async function baseMerged(db: Db, at: number): Promise<void> {
  await item(db, "base", null);
  await recordConfirmedRemoteMerge(db, {
    itemId: "base",
    repositoryOwner: "owner",
    repositoryName: "repo",
    pullNumber: 2,
    pullUrl: null,
    mergeSha: "base",
    confirmedAt: at,
  });
}

async function setState(db: Db, id: string, state: string): Promise<void> {
  await exec(db, sql`UPDATE work_item SET state=${state} WHERE id=${id}`);
  await exec(db, sql`UPDATE job SET status='done' WHERE payload->>'itemId'=${id}`);
}

test("two items that change a hot file do not run together; the second starts after the first merges", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER, "src/a.ts"]);
    await item(db, "second", [PROVIDER, "src/b.ts"], 2);
    const log: string[] = [];
    expect(
      await workspaceDispatch(db, { now: NOW, log: (line: string) => log.push(line) }),
    ).toEqual(["first"]);
    expect(await listItemHolds(db)).toEqual([
      { itemId: "second", reason: "overlap", blockers: ["first"], files: [PROVIDER] },
    ]);
    expect(log).toContain("item second held: waiting for first to start (both change provider.ts)");

    await setState(db, "first", "verifying");
    expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual([]);
    await setState(db, "first", "merge_queue");
    expect(await workspaceDispatch(db, { now: NOW + 2 })).toEqual([]);
    expect((await listItemHolds(db)).map((hold) => hold.reason)).toEqual(["overlap"]);

    await setState(db, "first", "merged");
    expect(await workspaceDispatch(db, { now: NOW + 3 })).toEqual(["second"]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("a hot file in the repository's parallel files holds nothing there, but still holds another repository", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await conflicted(db, [PROVIDER], NOW - 60_000, "other");
    await item(db, "first", [PROVIDER]);
    await item(db, "second", [PROVIDER], 2);
    await item(db, "third", [PROVIDER], 3, "other");
    await item(db, "fourth", [PROVIDER], 4, "other");
    const parallelFiles = (repository: string) => (repository === "owner/repo" ? [PROVIDER] : []);
    expect(await workspaceDispatch(db, { now: NOW, parallelFiles })).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.reason])).toEqual([
      ["fourth", "overlap"],
    ]);
  } finally {
    await close();
  }
});

test("with the overlap hold off, an item behind an occupant on a hot file starts and its hold ends", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER]);
    await item(db, "second", [PROVIDER], 2);
    await item(db, "third", [PROVIDER], 3);
    expect(await workspaceDispatch(db, { now: NOW, overlapHold: true })).toEqual(["first"]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.reason])).toEqual([
      ["second", "overlap"],
      ["third", "overlap"],
    ]);
    await setState(db, "first", "running");
    expect(await workspaceDispatch(db, { now: NOW + 1, overlapHold: false })).toEqual([
      "second",
      "third",
    ]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("an item is held on a file with one conflict under a one-conflict rule, and starts under a two-conflict rule", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER], 1);
    await item(db, "second", [PROVIDER], 2);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["first"]);
    await setState(db, "first", "running");
    expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual([]);
    expect(
      await workspaceDispatch(db, { now: NOW + 2, conflictProne: { conflicts: 2, days: 7 } }),
    ).toEqual(["second"]);
  } finally {
    await close();
  }
});

test("items that change different files run in parallel", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER]);
    await item(db, "second", ["src/b.ts"], 2);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["first", "second"]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("a shared file that is not hot holds nothing", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, ["src/other.ts"]);
    await item(db, "first", [PROVIDER]);
    await item(db, "second", [PROVIDER], 2);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["first", "second"]);
  } finally {
    await close();
  }
});

test("an item with no candidate yet is not held", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER]);
    await setState(db, "first", "running");
    await item(db, "second", null, 2);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["second"]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("a held item is not counted in the runner line", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "first", [PROVIDER]);
    await setState(db, "first", "running");
    await item(db, "second", [PROVIDER], 2);
    const waiting: string[] = [];
    expect(
      await workspaceDispatch(db, {
        now: NOW,
        onWaiting: (ids: readonly string[]) => waiting.push(...ids),
      }),
    ).toEqual([]);
    expect(waiting).toEqual([]);
  } finally {
    await close();
  }
});

async function blocks(db: Db, blocker: string, blocked: string): Promise<void> {
  await exec(
    db,
    sql`INSERT INTO work_dependency(blocker_kind,blocker_ref,blocked_kind,blocked_ref) VALUES('linear',${`lin-item-${blocker}`},'linear',${`lin-item-${blocked}`})`,
  );
}

test("a merge-queue item that depends on the queued item does not hold it", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "dependent", [PROVIDER]);
    await setState(db, "dependent", "merge_queue");
    await item(db, "prerequisite", [PROVIDER], 2);
    await blocks(db, "prerequisite", "dependent");
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["prerequisite"]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("an item that depends on the queued item through another issue does not hold it", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "dependent", [PROVIDER]);
    await setState(db, "dependent", "merge_queue");
    await item(db, "middle", null);
    await setState(db, "middle", "merged");
    await item(db, "prerequisite", [PROVIDER], 2);
    await blocks(db, "prerequisite", "middle");
    await blocks(db, "middle", "dependent");
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["prerequisite"]);
  } finally {
    await close();
  }
});

test("an item the queued item depends on still holds it", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "prerequisite", [PROVIDER]);
    await setState(db, "prerequisite", "merge_queue");
    await item(db, "dependent", [PROVIDER], 2);
    await blocks(db, "dependent", "unrelated");
    expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.reason])).toEqual([
      ["dependent", "overlap"],
    ]);
  } finally {
    await close();
  }
});

/** A place in the repository's merge queue, kept while the item is back with the agent. */
async function place(db: Db, id: string, readyAt: number): Promise<void> {
  await exec(
    db,
    sql`INSERT INTO merge_queue_entry(item_id,repository,ready_at,kept) VALUES(${id},'owner/repo',${readyAt},1)`,
  );
}

test("a merge-queue item behind the returned front does not hold it", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "follower", [PROVIDER]);
    await setState(db, "follower", "merge_queue");
    await place(db, "follower", 20);
    await item(db, "front", [PROVIDER], 2);
    await place(db, "front", 10);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["front"]);
    expect(await listItemHolds(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("a running item does not hold a returned item that keeps its merge-queue place", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "running", [PROVIDER]);
    await setState(db, "running", "running");
    await item(db, "front", [PROVIDER], 2);
    await place(db, "front", 10);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual(["front"]);
  } finally {
    await close();
  }
});

test("a merge-queue item ahead of a returned item still holds it", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "ahead", [PROVIDER]);
    await setState(db, "ahead", "merge_queue");
    await place(db, "ahead", 10);
    await item(db, "returned", [PROVIDER], 2);
    await place(db, "returned", 20);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
    expect(await listItemHolds(db)).toEqual([
      { itemId: "returned", reason: "overlap", blockers: ["ahead"], files: [PROVIDER] },
    ]);
  } finally {
    await close();
  }
});

test("hot files come from conflict restarts in the last 7 days", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, ["src/old.ts"], NOW - 7 * DAY - 1);
    expect(await hotFiles(db, NOW, ONCE)).toEqual([]);
    await exec(db, sql`DELETE FROM work_item_repository`);
    await exec(db, sql`DELETE FROM rebase_return`);
    await exec(db, sql`DELETE FROM work_item`);
    await conflicted(db, [PROVIDER, "src/index.ts"]);
    expect(await hotFiles(db, NOW, ONCE)).toEqual([
      { repository: "owner/repo", path: PROVIDER, conflicts: 1, items: ["earlier"] },
      { repository: "owner/repo", path: "src/index.ts", conflicts: 1, items: ["earlier"] },
    ]);
  } finally {
    await close();
  }
});

test("a conflict restart without files counts the files a merge before it shared", async () => {
  const { db, close } = await tempStore();
  try {
    await baseMerged(db, NOW - 180_000);
    await item(db, "merged", [PROVIDER, "src/a.ts"]);
    await recordConfirmedRemoteMerge(db, {
      itemId: "merged",
      repositoryOwner: "owner",
      repositoryName: "repo",
      pullNumber: 1,
      pullUrl: null,
      mergeSha: "merge",
      confirmedAt: NOW - 120_000,
    });
    await item(db, "returned", [PROVIDER, "src/b.ts"]);
    await recordRebaseReturn(db, {
      itemId: "returned",
      jobId: 1,
      candidate: "head-returned",
      reason: "github_queue",
      files: null,
      recordedAt: NOW - 60_000,
    });
    expect(await hotFiles(db, NOW, ONCE)).toEqual([
      { repository: "owner/repo", path: PROVIDER, conflicts: 1, items: ["returned"] },
    ]);
  } finally {
    await close();
  }
});

test("a later candidate does not change the files of an earlier conflict", async () => {
  const { db, close } = await tempStore();
  try {
    await baseMerged(db, NOW - 180_000);
    await item(db, "merged", [PROVIDER, "src/a.ts", "src/c.ts"], NOW - 200_000);
    await recordConfirmedRemoteMerge(db, {
      itemId: "merged",
      repositoryOwner: "owner",
      repositoryName: "repo",
      pullNumber: 1,
      pullUrl: null,
      mergeSha: "merge",
      confirmedAt: NOW - 120_000,
    });
    await item(db, "returned", [PROVIDER, "src/b.ts"], NOW - 100_000);
    await recordRebaseReturn(db, {
      itemId: "returned",
      jobId: 1,
      candidate: "head-returned",
      reason: "github_queue",
      files: null,
      recordedAt: NOW - 60_000,
    });
    // The fix drops provider.ts and adds c.ts, which the merge also changed.
    await saveChangedPaths(db, {
      itemId: "returned",
      head: "head-fixed",
      paths: ["src/b.ts", "src/c.ts"],
      recordedAt: NOW - 30_000,
    });
    // A later candidate of the merged item does not change what it merged.
    await saveChangedPaths(db, {
      itemId: "merged",
      head: "head-later",
      paths: ["src/b.ts"],
      recordedAt: NOW - 10_000,
    });
    expect((await hotFiles(db, NOW, ONCE)).map((file) => file.path)).toEqual([PROVIDER]);
  } finally {
    await close();
  }
});

test("held items that change the same hot file start oldest first", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "holder", [PROVIDER]);
    await setState(db, "holder", "running");
    await item(db, "a", [PROVIDER], 3);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
    await item(db, "b", [PROVIDER], 4);
    await item(db, "c", [PROVIDER], 4);
    expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual([]);
    expect(await db.run((q) => listOverlapHoldAgesSteps(q))).toEqual(
      new Map([
        ["a", NOW],
        ["b", NOW + 1],
        ["c", NOW + 1],
      ]),
    );

    await setState(db, "holder", "merged");
    const log: string[] = [];
    expect(
      await workspaceDispatch(db, { now: NOW + 2, log: (line: string) => log.push(line) }),
    ).toEqual(["a"]);
    expect(await listItemHolds(db)).toEqual([
      { itemId: "b", reason: "overlap", blockers: ["a"], files: [PROVIDER] },
      { itemId: "c", reason: "overlap", blockers: ["a"], files: [PROVIDER] },
    ]);
    expect(log).toContain("item b held: waiting for a to start (both change provider.ts)");

    await setState(db, "a", "running");
    expect(await workspaceDispatch(db, { now: NOW + 3 })).toEqual([]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.blockers])).toEqual([
      ["b", ["a"]],
      ["c", ["a"]],
    ]);
  } finally {
    await close();
  }
});

test("an item keeps its hold age across a restart from failed and a conflict restart", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "holder", [PROVIDER]);
    await setState(db, "holder", "running");
    await item(db, "a", [PROVIDER], 3);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
    await setState(db, "holder", "merged");
    expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual(["a"]);
    await setState(db, "a", "running");
    expect(await workspaceDispatch(db, { now: NOW + 2 })).toEqual([]);
    expect(await listItemHolds(db)).toEqual([]);
    expect((await db.run((q) => listOverlapHoldAgesSteps(q))).get("a")).toBe(NOW);

    await setState(db, "a", "failed");
    expect(await workspaceDispatch(db, { now: NOW + 3 })).toEqual([]);
    await item(db, "second", [PROVIDER]);
    await setState(db, "second", "running");
    await setState(db, "a", "queued");
    await item(db, "c", [PROVIDER], 4);
    expect(await workspaceDispatch(db, { now: NOW + 4 })).toEqual([]);
    expect((await db.run((q) => listOverlapHoldAgesSteps(q))).get("a")).toBe(NOW);
    await setState(db, "second", "merged");
    expect(await workspaceDispatch(db, { now: NOW + 5 })).toEqual(["a"]);

    await setState(db, "a", "merge_queue");
    expect(await workspaceDispatch(db, { now: NOW + 6 })).toEqual([]);
    await setState(db, "a", "queued");
    expect(await workspaceDispatch(db, { now: NOW + 7 })).toEqual(["a"]);
    expect(await listItemHolds(db)).toEqual([
      { itemId: "c", reason: "overlap", blockers: ["a"], files: [PROVIDER] },
    ]);
    expect((await db.run((q) => listOverlapHoldAgesSteps(q))).get("a")).toBe(NOW);

    await setState(db, "a", "merged");
    expect(await workspaceDispatch(db, { now: NOW + 8 })).toEqual(["c"]);
    expect((await db.run((q) => listOverlapHoldAgesSteps(q))).has("a")).toBe(false);
  } finally {
    await close();
  }
});

test("an item without a candidate is never held, even behind an older held item", async () => {
  const { db, close } = await tempStore();
  try {
    await conflicted(db, [PROVIDER]);
    await item(db, "holder", [PROVIDER]);
    await setState(db, "holder", "running");
    await item(db, "a", [PROVIDER], 3);
    expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
    await item(db, "unknown", null, 4);
    expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual(["unknown"]);
    expect((await listItemHolds(db)).map((hold) => hold.itemId)).toEqual(["a"]);
    expect((await db.run((q) => listOverlapHoldAgesSteps(q))).has("unknown")).toBe(false);
  } finally {
    await close();
  }
});

async function heldBehindHolder(db: Db): Promise<void> {
  await conflicted(db, [PROVIDER]);
  await item(db, "holder", [PROVIDER]);
  await setState(db, "holder", "running");
  await item(db, "a", [PROVIDER], 3);
  expect(await workspaceDispatch(db, { now: NOW })).toEqual([]);
  await item(db, "b", [PROVIDER], 4);
  expect(await workspaceDispatch(db, { now: NOW + 1 })).toEqual([]);
  expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.blockers])).toEqual([
    ["a", ["holder"]],
    ["b", ["holder"]],
  ]);
}

test("an older waiter blocked by a dependency does not hold a newer item on the same hot file", async () => {
  const { db, close } = await tempStore();
  try {
    await heldBehindHolder(db);
    await item(db, "dependency", null);
    await setState(db, "dependency", "running");
    await blocks(db, "dependency", "a");
    await setState(db, "holder", "merged");
    expect(await workspaceDispatch(db, { now: NOW + 2 })).toEqual(["b"]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.reason])).toEqual([
      ["a", "blocked"],
    ]);
  } finally {
    await close();
  }
});

test("an older waiter whose last runner slot goes to earlier work does not hold a newer item that has a slot", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair } = await workspaceWithRunners(db);
    const full = await pair("full", 1, null);
    const open = await pair("open", 1, null);
    await heldBehindHolder(db);
    await item(db, "other", ["src/other.ts"]);
    await setState(db, "holder", "merged");
    const runners = (itemId: string): ItemRunnerVerdicts => ({
      repository: "owner/repo",
      agent: "claude",
      runners: [
        itemId === "b"
          ? { id: open, name: "open", rejection: null, hostConfig: null }
          : { id: full, name: "full", rejection: null, hostConfig: null },
      ],
    });
    const journaled: string[] = [];
    const restore = setJournalSink((line) => journaled.push(line));
    try {
      const pass = (now: number) =>
        workspaceDispatch(db, {
          now,
          itemRunners: (_q: Q, itemId: string) => syncSteps(() => runners(itemId)),
        });
      expect(await pass(NOW + 2)).toEqual(["other", "b"]);
      expect(await pass(NOW + 3)).toEqual([]);
    } finally {
      restore();
    }
    expect(journaled.filter((line) => line.startsWith("overlap_waiter_skipped"))).toEqual([
      "overlap_waiter_skipped item=b waiter=a waiter_reason=slot",
    ]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.blockers])).toEqual([
      ["a", ["b"]],
    ]);
  } finally {
    await close();
  }
});

test("a waiter whose runner fills during admission does not hold a newer item that has a slot", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair } = await workspaceWithRunners(db);
    const first = await pair("first", 1, null);
    const second = await pair("second", 1, null);
    const third = await pair("third", 1, null);
    const [one, two, three] = ["src/one.ts", "src/two.ts", "src/three.ts"];
    await conflicted(db, [one, two, three]);
    await item(db, "holder", [one, two, three]);
    await setState(db, "holder", "running");
    const waiters = [
      ["v", [one], 2],
      ["w", [one, two], 3],
      ["a", [two, three], 5],
      ["b", [three], 7],
    ] as const;
    for (const [index, [id, paths, created]] of waiters.entries()) {
      await item(db, id, paths, created);
      expect(await workspaceDispatch(db, { now: NOW + index })).toEqual([]);
    }
    await putWorkspaceUser(db, {
      id: "y",
      linearUserId: "linear-y",
      name: "y",
      email: "y@example.invalid",
    });
    await exec(db, sql`UPDATE work_item SET owner_user_id='y' WHERE id='b'`);
    await item(db, "e", ["src/e.ts"], 1);
    await item(db, "d", ["src/d.ts"], 6);
    await setState(db, "holder", "merged");
    const runnerOf: Record<string, string> = { e: first, v: first, a: first, d: second, w: second };
    const runners = (itemId: string): ItemRunnerVerdicts => ({
      repository: "owner/repo",
      agent: "claude",
      runners: [{ id: runnerOf[itemId] ?? third, name: itemId, rejection: null, hostConfig: null }],
    });
    expect(
      await workspaceDispatch(db, {
        now: NOW + 4,
        itemRunners: (_q: Q, itemId: string) => syncSteps(() => runners(itemId)),
      }),
    ).toEqual(["e", "b", "d"]);
  } finally {
    await close();
  }
});

test("an older waiter whose owner is at its cap does not hold a newer item from another owner", async () => {
  const { db, close } = await tempStore();
  try {
    await heldBehindHolder(db);
    await setState(db, "holder", "merged");
    await item(db, "busy", ["src/other.ts"]);
    await setState(db, "busy", "running");
    for (const id of ["x", "y"])
      await putWorkspaceUser(db, {
        id,
        linearUserId: `linear-${id}`,
        name: id,
        email: `${id}@example.invalid`,
      });
    for (const [id, owner] of [
      ["busy", "x"],
      ["a", "x"],
      ["b", "y"],
    ])
      await exec(db, sql`UPDATE work_item SET owner_user_id=${owner} WHERE id=${id}`);
    expect(await workspaceDispatch(db, { now: NOW + 2, ownerCap: 1 })).toEqual(["b"]);
    expect((await listItemHolds(db)).map((hold) => [hold.itemId, hold.reason])).toEqual([
      ["a", "cap"],
    ]);
  } finally {
    await close();
  }
});
