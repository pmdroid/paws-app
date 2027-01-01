import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  distinctWorkspaceRepositoriesSteps,
  firstWorkspaceIdSteps,
  listWorkspaceIdsSteps,
  oldestWorkspaceNameSteps,
  recordWakeSteps,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItemSteps, seed, withoutForeignKeys } from "./pglite-fixtures";
import type { WorkItemState } from "../src/core";

function workspaces(db: Db) {
  return seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "w2",
        linearOrganizationId: "org-2",
        name: "Second",
        createdAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "w1",
        linearOrganizationId: "org-1",
        name: "First",
        createdAt: 2,
      }),
  );
}

function* itemSteps(
  q: Q,
  id: string,
  delegationId: string,
  sessionKey: string,
  state: WorkItemState = "queued",
) {
  yield* insertWorkItemSteps(q, id);
  yield* q.exec(
    q.orm
      .update(q.t.workItem)
      .set({ delegationId, sessionKey, state })
      .where(eq(q.t.workItem.id, id)),
  );
}

describePglite((open) => {
  test("workspace reads", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      expect(await db.run((q) => firstWorkspaceIdSteps(q))).toBeNull();
      expect(await db.run((q) => oldestWorkspaceNameSteps(q))).toBeNull();
      await workspaces(db);
      expect(await db.run((q) => firstWorkspaceIdSteps(q))).toBe("w1");
      expect(await db.run((q) => oldestWorkspaceNameSteps(q))).toBe("Second");
      expect((await db.run((q) => listWorkspaceIdsSteps(q))).sort()).toEqual(["w1", "w2"]);
      await db.run((q) => itemSteps(q, "open", "d1", "s1"));
      await db.run((q) => itemSteps(q, "done", "d2", "s2", "merged"));
    } finally {
      await close();
    }
  });

  test("repository reads", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      const mapping = (workspaceId: string, repository: string, teamId: string) => (q: Q) =>
        q.orm.insert(q.t.workspaceRepository).values({ workspaceId, repository, teamId });
      await seed(
        db,
        mapping("w1", "acme/b", "t1"),
        mapping("w1", "acme/a", "t2"),
        mapping("w2", "acme/b", "t1"),
      );
      expect(await db.run((q) => distinctWorkspaceRepositoriesSteps(q))).toEqual([
        "acme/a",
        "acme/b",
      ]);
    } finally {
      await close();
    }
  });

  test("a wake is recorded once per starting wall clock", async () => {
    const { db, close } = await open();
    try {
      const wake = { fromWall: 10, toWall: 20, sleptMs: 10, now: 21 };
      expect(await db.run((q) => recordWakeSteps(q, wake))).toBe(true);
      expect(await db.run((q) => recordWakeSteps(q, { ...wake, toWall: 30 }))).toBe(false);
    } finally {
      await close();
    }
  });
});
