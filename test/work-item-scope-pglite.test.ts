import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getWorkItemProjectIdSteps,
  getWorkItemScopeSteps,
  saveWorkItemProject,
  type Db,
} from "../src/db";
import { describePglite, insertWorkItem, seed, type PgliteTestDb } from "./pglite-fixtures";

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
        saveWorkItemProject(db, "item", value);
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

  test("an item keeps its project and labels as plain fields", async () =>
    withDb(open, async (db) => {
      await insertWorkItem(db, "item");
      const saveLabels = (labels: string[]) =>
        seed(db, (q) =>
          q.orm.update(q.t.workItem).set({ labels }).where(eq(q.t.workItem.id, "item")),
        );
      expect(await db.run((q) => getWorkItemScopeSteps(q, "item"))).toEqual({
        project: null,
        labels: [],
      });
      await saveWorkItemProject(db, "item", { id: "billing", name: "Billing" });
      await saveLabels([" needs deploy ", "", "Needs Deploy", "web"]);
      expect(await db.run((q) => getWorkItemScopeSteps(q, "item"))).toEqual({
        project: { id: "billing", name: "Billing" },
        labels: ["needs deploy", "web"],
      });
      await saveLabels([]);
      expect((await db.run((q) => getWorkItemScopeSteps(q, "item")))?.labels).toEqual([]);
      expect(await db.run((q) => getWorkItemScopeSteps(q, "missing"))).toBeNull();
    }));
});
