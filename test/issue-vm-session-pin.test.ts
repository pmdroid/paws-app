import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertIssueVmSteps,
  insertRun,
  setIssueVmRunnerSteps,
  updateLiveIssueVmStateSteps,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function resumedItem() {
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

test("an item without an issue VM prefers the runner of its run", async () => {
  const { home, vmRunner, verdicts } = await resumedItem();
  const found = await verdicts();
  expect(found?.runners.find((r) => r.rejection === null)?.id).toBe(home);
  expect(found?.runners.find((runner) => runner.id === vmRunner)?.rejection).toBeNull();
});

test("an item's own live issue VM wins over its session runner", async () => {
  const { home, vmRunner, ownVm, verdicts } = await resumedItem();
  await ownVm();
  const found = await verdicts();
  expect(found?.runners.find((runner) => runner.id === vmRunner)?.rejection).toBeNull();
  expect(found?.runners.find((runner) => runner.id === home)).toMatchObject({
    rejection: "the item runs only in its own issue VM",
    code: "other",
  });
});
