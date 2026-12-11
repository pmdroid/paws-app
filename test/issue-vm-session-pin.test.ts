import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setJournalSink } from "../src/core";
import {
  insertIssueVmSteps,
  insertRun,
  listItemHolds,
  setIssueVmRunnerSteps,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type Db,
  type ItemRunnerVerdicts,
  type Q,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function pinnedItem() {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const home = await pair("home", 2, [REPOSITORY]);
  const vmRunner = await pair("own-vm", 1, null);
  const itemId = `item-${Bun.randomUUIDv7()}`;
  await queue(itemId);
  const run = await insertRun(db, { itemId, now: NOW, status: "ended" });
  await seed(
    db,
    (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, itemId)),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId: home,
        workspaceId: workspace.id,
        commandId: "earlier",
        generation: 1,
        runnerFence: 0,
        leaseUntil: NOW - 1,
        endedAt: NOW - 1,
        teardownConfirmedAt: NOW - 1,
      }),
  );
  const ownVm = () =>
    db.run(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId,
        provider: "boat",
        now: NOW,
      });
      yield* setIssueVmRunnerSteps(q, { id, runnerId: vmRunner });
      yield* updateLiveIssueVmStateSteps(q, { id, state: "awake", now: NOW });
    });
  const verdicts = () =>
    db.run((q) => itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", now: NOW }));
  return { db, itemId, home, vmRunner, ownVm, verdicts };
}

test("an item without an issue VM stays pinned to the runner of its run", async () => {
  const { home, vmRunner, verdicts } = await pinnedItem();
  const found = await verdicts();
  expect(found?.placementPinnedRunnerId).toBe(home);
  expect(found?.runners.find((runner) => runner.id === vmRunner)?.code).toBe("pinned_elsewhere");
});

test("an item's own live issue VM wins over the pin to its session runner", async () => {
  const { home, vmRunner, ownVm, verdicts } = await pinnedItem();
  await ownVm();
  const found = await verdicts();
  expect(found?.placementPinnedRunnerId).toBeUndefined();
  expect(found?.runners.find((runner) => runner.id === vmRunner)?.rejection).toBeNull();
  expect(found?.runners.find((runner) => runner.id === home)).toMatchObject({
    rejection: "the item runs only in its own issue VM",
    code: "other",
  });
  expect(found?.runners.some((runner) => runner.code === "pinned_elsewhere")).toBe(false);
});

test("an item with its own VM that every runner refuses is held, not started, and journaled once", async () => {
  const { db, itemId, home, vmRunner, ownVm } = await pinnedItem();
  await ownVm();
  const deadlocked = (): ItemRunnerVerdicts => ({
    repository: REPOSITORY,
    agent: "claude",
    runners: [
      {
        id: home,
        name: "home",
        rejection: "the item runs only in its own issue VM",
        code: "other",
        hostConfig: null,
      },
      {
        id: vmRunner,
        name: "own-vm",
        rejection: "run pinned to home",
        code: "pinned_elsewhere",
        hostConfig: null,
      },
    ],
  });
  const pass = (now: number) =>
    dispatch(db as Db, {
      now,
      admission: workspaceAdmission(db),
      issueVm: () => syncSteps(() => ({ runnerId: vmRunner })),
      itemRunners: (_q: Q) => syncSteps(deadlocked),
    });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    for (let i = 0; i < 5; i++) expect(await pass(NOW + i * 3_000)).toEqual([]);
  } finally {
    restore();
  }
  expect(await listItemHolds(db)).toEqual([
    {
      itemId,
      reason: "slot",
      blockers: ["Its issue VM own-vm can't take it: run pinned to home"],
    },
  ]);
  const starts = await db.run((q) =>
    q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.queue, "item.start"))),
  );
  expect(starts).toEqual([]);
  expect(lines.filter((line) => line.startsWith("placement deadlock"))).toEqual([
    `placement deadlock item=${itemId}`,
  ]);
});
