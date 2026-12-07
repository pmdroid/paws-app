import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { insertRun, updateRunnerStatus, type Db } from "../src/db";
import { ownRunnerFreeSteps } from "../src/runner-placement";
import { workspaceWithRunners, REPOSITORY, NOW } from "./runner-slot-fixture";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function setup() {
  const { db, close } = await tempStore();
  closeStores.push(close);
  const fixture = await workspaceWithRunners(db);
  await fixture.queue("a");
  return { db, ...fixture };
}

const ownFree = (db: Db) =>
  db.run((q) => ownRunnerFreeSteps(q, db, { itemId: "a", agent: "claude", now: NOW }));

test("a free personal runner of the item owner can take the item", async () => {
  const { db, pair } = await setup();
  await pair("own", 1, [REPOSITORY]);
  expect(await ownFree(db)).toBe(true);
});

test("an owner without a runner has no own runner free", async () => {
  const { db } = await setup();
  expect(await ownFree(db)).toBe(false);
});

test("a full own runner is not free", async () => {
  const { db, pair, queue, workspace } = await setup();
  const runnerId = await pair("own", 1, [REPOSITORY]);
  await queue("busy");
  const run = await insertRun(db, { itemId: "busy", now: NOW, status: "active" });
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      generation: 1,
      runnerFence: 0,
      runId: run.id,
      runnerId,
      workspaceId: workspace.id,
      commandId: "busy",
      leaseUntil: NOW + 60 * 60_000,
    }),
  );
  expect(await ownFree(db)).toBe(false);
});

test("a paused own runner is not free", async () => {
  const { db, pair, workspace, userId } = await setup();
  const runnerId = await pair("own", 1, [REPOSITORY]);
  await updateRunnerStatus(db, {
    runnerId,
    workspaceId: workspace.id,
    userId,
    status: "paused",
    now: NOW,
  });
  expect(await ownFree(db)).toBe(false);
});

test("an own runner that does not allow the repository is not free", async () => {
  const { db, pair } = await setup();
  await pair("own", 1, ["other/repo"]);
  expect(await ownFree(db)).toBe(false);
});

test("an issue VM runner never counts as the owner's own runner", async () => {
  const { db, pair } = await setup();
  const runnerId = await pair("paws-iv-a", 1, [REPOSITORY]);
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, runnerId)),
  );
  expect(await ownFree(db)).toBe(false);
});
