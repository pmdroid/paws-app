import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readAlerts } from "../src/alerts";
import {
  insertRun,
  pinnedRunnerBacklogsSteps,
  recordRunnerRepositories,
  saveItemHolds,
  saveQueuePositionsSteps,
  type Db,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const MINUTE = 60_000;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function database(): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  return db;
}

function pins(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({
          itemId: q.t.itemHold.itemId,
          runnerId: q.t.itemHold.pinnedRunnerId,
          since: q.t.itemHold.pinnedSince,
        })
        .from(q.t.itemHold),
    ),
  );
}

test("a held item keeps its run's pin and start time when no runner is eligible", async () => {
  const db = await database();
  const { pair, queue, workspace } = await workspaceWithRunners(db);
  await pair("goldbox", 2, [REPOSITORY]);
  const agentbox = await pair("agentbox", 1, ["other/repo"]);
  await queue("pinned");
  const earlier = await insertRun(db, { itemId: "pinned", now: NOW, status: "ended" });
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ currentRunId: earlier.id })
        .where(eq(q.t.workItem.id, "pinned")),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: earlier.id,
        runnerId: agentbox,
        workspaceId: workspace.id,
        commandId: "earlier",
        generation: 1,
        runnerFence: 0,
        leaseUntil: NOW - 1,
        endedAt: NOW - 1,
        teardownConfirmedAt: NOW - 1,
      }),
  );
  const pass = async (now: number) => {
    await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: now }));
    return dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) => itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", now }),
    });
  };
  const verdicts = await db.run((q) =>
    itemRunnerVerdictsSteps(q, db, { itemId: "pinned", agent: "claude", now: NOW }),
  );
  expect(verdicts?.runners.every((runner) => runner.rejection !== null)).toBe(true);
  expect(verdicts?.pinnedRunnerId).toBeUndefined();

  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + MINUTE)).toEqual([]);
  expect(await pins(db)).toEqual([{ itemId: "pinned", runnerId: agentbox, since: NOW }]);
  expect(await db.run((q) => pinnedRunnerBacklogsSteps(q))).toEqual([
    {
      runnerId: agentbox,
      runnerName: "agentbox",
      pinned: 1,
      front: { itemId: "pinned", identifier: "pinned", since: NOW },
      behind: 0,
    },
  ]);

  await recordRunnerRepositories(db, agentbox, [REPOSITORY], NOW + 2 * MINUTE);
  expect(await pass(NOW + 2 * MINUTE)).toEqual(["pinned"]);
  expect(await pins(db)).toEqual([]);
});

async function backlog(db: Db, pinned: number, behind: number, since: number) {
  const ids = Array.from({ length: pinned + behind }, (_, i) => `PAS-${i + 1}`);
  await withoutForeignKeys(db);
  for (const id of ids) await insertWorkItem(db, id);
  await seed(db, (q) =>
    q.orm.insert(q.t.runner).values({
      id: "runner-1",
      workspaceId: "workspace",
      ownerUserId: "owner",
      name: "hetzner-01",
      status: "active",
      createdAt: 0,
    }),
  );
  await saveItemHolds(
    db,
    ids.map((itemId, i) => ({
      itemId,
      reason: "slot",
      blockers: [],
      ...(i < pinned ? { pinnedRunnerId: "runner-1" } : {}),
    })),
    since,
  );
  await db.transaction((q) => saveQueuePositionsSteps(q, ids, { busy: 2, total: 2 }, since));
}

test("the read counts items pinned to each runner and the items queued behind the front", async () => {
  const db = await database();
  await backlog(db, 2, 4, NOW);
  expect(await db.run((q) => pinnedRunnerBacklogsSteps(q))).toEqual([
    {
      runnerId: "runner-1",
      runnerName: "hetzner-01",
      pinned: 2,
      front: { itemId: "PAS-1", identifier: "PAS-1", since: NOW },
      behind: 5,
    },
  ]);
  await saveItemHolds(db, [{ itemId: "PAS-2", reason: "slot", blockers: [] }], NOW + MINUTE);
  expect(await pins(db)).toEqual([{ itemId: "PAS-2", runnerId: null, since: null }]);
  expect(await db.run((q) => pinnedRunnerBacklogsSteps(q))).toEqual([]);
});

test.each([
  [5, 31, true],
  [4, 31, false],
  [5, 29, false],
])(
  "runner_pinned_backlog with %i items behind for %i minutes fires: %p",
  async (behind, minutes, fires) => {
    const db = await database();
    await backlog(db, 1, behind, NOW - minutes * MINUTE);
    const alert = (await readAlerts(db, NOW)).find((found) =>
      found.id.startsWith("runner_pinned_backlog:"),
    );
    if (!fires) return expect(alert).toBeUndefined();
    expect(alert).toEqual({
      id: "runner_pinned_backlog:runner-1",
      severity: "warning",
      title: `5 queued items wait behind PAS-1, pinned to hetzner-01 for ${minutes} min`,
      detail:
        "PAS-1 waits for a slot on hetzner-01, the runner its run is pinned to. 1 queued item is pinned to hetzner-01. Free a slot there or stop PAS-1.",
      since: NOW - minutes * MINUTE,
      count: 5,
    });
  },
);
