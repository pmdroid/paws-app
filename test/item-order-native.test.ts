import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  listItemBlockerNodesSteps,
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  readItemDependencyTargetSteps,
  saveItemDependenciesSteps,
  listWorkGroupChildren,
  setWorkGroupParent,
  type Db,
} from "../src/db";
import { blockingIssuesSteps, itemReadiness } from "../src/intake";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  return db;
}

function native(
  db: Db,
  id: string,
  state: "queued" | "merged" | "completed" | "cancelled" = "queued",
) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id,
      delegationId: `delegation-${id}`,
      title: `Work ${id}`,
      state,
      position: 0,
      branchName: `paws/${id}`,
      createdAt: 1,
    }),
  );
}

function setState(db: Db, id: string, state: "merged" | "cancelled" | "running") {
  return db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))),
  );
}

test("two work items with no outside issue run in order", async () => {
  const db = await openStore();
  await native(db, "first");
  await native(db, "second");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, "second", [{ kind: "item", ref: "first" }]),
  );

  expect(await itemReadiness(db, "first", "start")).toBeNull();
  expect(await itemReadiness(db, "second", "start")).toBe("blocked");
  expect(await db.run((q) => blockingIssuesSteps(q, "second"))).toEqual(["first"]);

  await setState(db, "first", "merged");
  expect(await itemReadiness(db, "second", "start")).toBe("blocked");
  await seed(db, (q) =>
    q.orm.insert(q.t.remoteMergeFact).values({
      itemId: "first",
      repositoryOwner: "acme",
      repositoryName: "app",
      pullNumber: 1,
      mergeSha: "abc123",
      confirmedAt: 2,
    }),
  );
  expect(await itemReadiness(db, "second", "start")).toBeNull();
  expect(await db.run((q) => blockingIssuesSteps(q, "second"))).toEqual([]);
});

test("only the current run's confirmed no-change decision releases local code", async () => {
  const db = await openStore();
  await native(db, "first", "completed");
  await native(db, "second");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, "second", [{ kind: "item", ref: "first" }]),
  );
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delivery: "local_branch", currentRunId: "current" })
        .where(eq(q.t.workItem.id, "first")),
    (q) => q.orm.insert(q.t.workItemTask).values({ itemId: "first", mode: "code" }),
    (q) =>
      q.orm.insert(q.t.question).values({
        id: "choice",
        itemId: "first",
        runId: "old",
        sessionId: "session",
        kind: "ci-help",
        status: "answered",
        body: "Continue?",
        reason: "nothing_to_publish",
        answer: "Complete without a change",
        createdAt: 1,
        answeredAt: 2,
      }),
  );
  const readiness = () => itemReadiness(db, "second", "start");
  expect(await readiness()).toBe("blocked");
  for (const answer of [
    { runId: "current", answer: "Send back to the agent" },
    { answer: "Complete without a change", reason: "other" },
    { reason: "nothing_to_publish", cancelledAt: 3 },
  ]) {
    await seed(db, (q) =>
      q.orm.update(q.t.question).set(answer).where(eq(q.t.question.id, "choice")),
    );
    expect(await readiness()).toBe("blocked");
  }
  await seed(db, (q) =>
    q.orm.update(q.t.question).set({ cancelledAt: null }).where(eq(q.t.question.id, "choice")),
  );
  expect(await readiness()).toBeNull();
  expect(await db.run((q) => blockingIssuesSteps(q, "second"))).toEqual([]);
});

test("a cancelled blocker keeps holding its dependent", async () => {
  const db = await openStore();
  await native(db, "first");
  await native(db, "second");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, "second", [{ kind: "item", ref: "first" }]),
  );
  await setState(db, "first", "cancelled");
  expect(await itemReadiness(db, "second", "start")).toBe("blocked");
});

test("saving a dependency refuses a cycle, a self edge and an unknown item", async () => {
  const db = await openStore();
  await native(db, "a");
  await native(db, "b");
  await native(db, "c");
  await db.transaction((q) => saveItemDependenciesSteps(q, "b", [{ kind: "item", ref: "a" }]));
  await db.transaction((q) => saveItemDependenciesSteps(q, "c", [{ kind: "item", ref: "b" }]));
  await expect(
    db.transaction((q) => saveItemDependenciesSteps(q, "a", [{ kind: "item", ref: "c" }])),
  ).rejects.toThrow();
  await expect(
    db.transaction((q) => saveItemDependenciesSteps(q, "a", [{ kind: "item", ref: "a" }])),
  ).rejects.toThrow();
  await expect(
    db.transaction((q) => saveItemDependenciesSteps(q, "a", [{ kind: "item", ref: "missing" }])),
  ).rejects.toThrow();
  expect(await itemReadiness(db, "a", "start")).toBeNull();
});

test("saving replaces an item's blockers and keeps an outside issue as a blocker", async () => {
  const db = await openStore();
  await native(db, "a");
  await native(db, "b");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, "b", [
      { kind: "item", ref: "a" },
      { kind: "github", ref: "issue-7" },
    ]),
  );
  const target = (await db.run((q) => readItemDependencyTargetSteps(q, "b")))!;
  expect(await db.run((q) => listItemBlockerNodesSteps(q, target))).toEqual([
    { kind: "github", ref: "issue-7" },
    { kind: "item", ref: "a" },
  ]);
  expect(await db.run((q) => blockingIssuesSteps(q, "b"))).toEqual(["issue-7", "a"]);

  await db.transaction((q) => saveItemDependenciesSteps(q, "b", []));
  expect(await db.run((q) => listItemBlockerNodesSteps(q, target))).toEqual([]);
  expect(await itemReadiness(db, "b", "start")).toBeNull();
});

test("migrating keeps each stored Linear blocker as a Linear edge", async () => {
  const dir = join(tempHome(), "pglite");
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === "0173_dependencies_by_work_item"),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const old = postgresDb(drizzle({ client, schema: pgSchema }));
  await migrate(drizzle({ client, schema: pgSchema }), { migrationsFolder: folder });
  await sqlRun(
    old,
    `INSERT INTO task_block (blocker_linear_issue_id, blocked_linear_issue_id)
     VALUES ('issue-1', 'issue-2'), ('outside', 'issue-2')`,
  );
  await client.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(
      await sqlRows(
        migrated.store,
        "SELECT blocker_kind, blocker_ref, blocked_kind, blocked_ref FROM work_dependency ORDER BY blocker_ref",
      ),
    ).toEqual([
      {
        blocker_kind: "linear",
        blocker_ref: "issue-1",
        blocked_kind: "linear",
        blocked_ref: "issue-2",
      },
      {
        blocker_kind: "linear",
        blocker_ref: "outside",
        blocked_kind: "linear",
        blocked_ref: "issue-2",
      },
    ]);
  } finally {
    await migrated.close();
  }
});

test("a work group lists its children in order and refuses a loop", async () => {
  const db = await openStore();
  await native(db, "parent");
  await native(db, "child-a");
  await native(db, "child-b");
  await setWorkGroupParent(db, "child-b", "parent");
  await setWorkGroupParent(db, "child-a", "parent");
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ position: 1 }).where(eq(q.t.workItem.id, "child-b"))),
  );
  expect((await listWorkGroupChildren(db, "parent")).map((child) => child.id)).toEqual([
    "child-a",
    "child-b",
  ]);
  await expect(setWorkGroupParent(db, "parent", "child-a")).rejects.toThrow();
  await expect(setWorkGroupParent(db, "parent", "parent")).rejects.toThrow();
  await expect(setWorkGroupParent(db, "child-a", "missing")).rejects.toThrow();
  await setWorkGroupParent(db, "child-a", null);
  expect((await listWorkGroupChildren(db, "parent")).map((child) => child.id)).toEqual(["child-b"]);
});
