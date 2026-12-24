import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyLinearIssueLabelsSteps,
  applyLinearIssueProjectSteps,
  getWorkItemProjectIdSteps,
  getWorkItemScopeSteps,
  saveWorkItemLabelsSteps,
  saveWorkItemProjectSteps,
  type Db,
} from "../src/db";
import { describePglite, insertWorkItem, type PgliteTestDb } from "./pglite-fixtures";

async function withDb(open: () => Promise<PgliteTestDb>, body: (db: Db) => Promise<void>) {
  const { db, close } = await open();
  try {
    await body(db);
  } finally {
    await close();
  }
}

function project(db: Db, itemId: string) {
  return db.run(function* (q) {
    const { workItem } = q.t;
    return yield* q.one(
      q.orm
        .select({ id: workItem.projectId, name: workItem.projectName })
        .from(workItem)
        .where(eq(workItem.id, itemId)),
    );
  });
}

describePglite((open) => {
  test("a missing project name keeps the stored one only for the same project", async () =>
    withDb(open, async (db) => {
      await insertWorkItem(db, "item");
      const save = (value: { id: string; name: string | null } | null) =>
        db.run((q) => saveWorkItemProjectSteps(q, "item", value));
      expect(await db.run((q) => getWorkItemProjectIdSteps(q, "item"))).toBeNull();
      await save({ id: " p1 ", name: " Alpha " });
      expect(await project(db, "item")).toEqual({ id: "p1", name: "Alpha" });
      await save({ id: "p1", name: null });
      expect(await project(db, "item")).toEqual({ id: "p1", name: "Alpha" });
      await save({ id: "p2", name: "" });
      expect(await project(db, "item")).toEqual({ id: "p2", name: null });
      await save({ id: " ", name: "Ignored" });
      expect(await project(db, "item")).toEqual({ id: null, name: null });
      expect(await db.run((q) => getWorkItemProjectIdSteps(q, "missing"))).toBeNull();
    }));

  test("an issue's project moves every item of that issue and counts them", async () =>
    withDb(open, async (db) => {
      await insertWorkItem(db, "a");
      await insertWorkItem(db, "b");
      expect(
        await db.run((q) => applyLinearIssueProjectSteps(q, "issue-a", { id: "p", name: "P" })),
      ).toBe(1);
      expect(await db.run((q) => getWorkItemProjectIdSteps(q, "a"))).toBe("p");
      expect(await db.run((q) => getWorkItemProjectIdSteps(q, "b"))).toBeNull();
      expect(await db.run((q) => applyLinearIssueProjectSteps(q, "none", null))).toBe(0);
    }));

  test("an item keeps its project and labels as plain fields", async () =>
    withDb(open, async (db) => {
      await insertWorkItem(db, "item");
      expect(await db.run((q) => getWorkItemScopeSteps(q, "item"))).toEqual({
        project: null,
        labels: [],
      });
      await db.run(function* (q) {
        yield* saveWorkItemProjectSteps(q, "item", { id: "billing", name: "Billing" });
        yield* saveWorkItemLabelsSteps(q, "item", [" needs deploy ", "", "Needs Deploy", "web"]);
      });
      expect(await db.run((q) => getWorkItemScopeSteps(q, "item"))).toEqual({
        project: { id: "billing", name: "Billing" },
        labels: ["needs deploy", "web"],
      });
      await db.run((q) => saveWorkItemLabelsSteps(q, "item", []));
      expect((await db.run((q) => getWorkItemScopeSteps(q, "item")))?.labels).toEqual([]);
      expect(await db.run((q) => getWorkItemScopeSteps(q, "missing"))).toBeNull();
    }));

  test("an issue's labels replace the labels of every item of that issue", async () =>
    withDb(open, async (db) => {
      await insertWorkItem(db, "a");
      await insertWorkItem(db, "b");
      expect(await db.run((q) => applyLinearIssueLabelsSteps(q, "issue-a", ["Backend"]))).toBe(1);
      expect((await db.run((q) => getWorkItemScopeSteps(q, "a")))?.labels).toEqual(["Backend"]);
      expect((await db.run((q) => getWorkItemScopeSteps(q, "b")))?.labels).toEqual([]);
      expect(await db.run((q) => applyLinearIssueLabelsSteps(q, "none", ["x"]))).toBe(0);
    }));
});
