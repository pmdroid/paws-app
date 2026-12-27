import { expect, test } from "bun:test";
import {
  delegationWorkspaceIdSteps,
  insertItemContinuationSteps,
  listDelegationItemsSteps,
  readItemDelegationSteps,
  type Q,
} from "../src/db";
import { startTestWork, testIssue, TEST_WORKSPACE } from "./start-work";
import { describePglite, seed, withoutForeignKeys } from "./pglite-fixtures";

function item(q: Q, id: string, position: number) {
  return q.orm.insert(q.t.workItem).values({
    id,
    delegationId: "group",
    linearIssueId: `issue-${id}`,
    linearIdentifier: `ENG-${id}`,
    title: `Title ${id}`,
    state: "queued",
    branchName: `paws/${id}`,
    position,
    createdAt: 0,
  });
}

describePglite((open) => {
  test("an older delegation's items come back in order, and an item names its delegation", async () => {
    const { db, close } = await open();
    try {
      await seed(
        db,
        (q) => item(q, "b", 1),
        (q) => item(q, "a", 0),
      );
      expect(await db.run((q) => listDelegationItemsSteps(q, "group"))).toEqual([
        {
          id: "a",
          delegationId: "group",
          linearIssueId: "issue-a",
          linearIdentifier: "ENG-a",
          title: "Title a",
          state: "queued",
          branchName: "paws/a",
          position: 0,
          version: 0,
        },
        expect.objectContaining({ id: "b", position: 1 }),
      ]);
      expect(await db.run((q) => readItemDelegationSteps(q, "a"))).toEqual({
        delegationId: "group",
        issueId: "issue-a",
        cancelRequested: 0,
      });
      expect(await db.run((q) => readItemDelegationSteps(q, "missing"))).toBeNull();
    } finally {
      await close();
    }
  });

  test("a continuation records the item it continues", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await db.run((q) => insertItemContinuationSteps(q, "next", "previous", "paws/previous"));
      const rows = await db.run((q) => q.all(q.orm.select().from(q.t.itemContinuation)));
      expect(rows).toEqual([
        expect.objectContaining({
          itemId: "next",
          previousItemId: "previous",
          branch: "paws/previous",
        }),
      ]);
    } finally {
      await close();
    }
  });

  test("started work names the workspace it was started in", async () => {
    const { db, close } = await open();
    try {
      const started = await startTestWork(db, testIssue("ENG-7"));
      const workspaceOf = (id: string) => db.run((q) => delegationWorkspaceIdSteps(q, id));
      expect(await workspaceOf(started.delegationId)).toBe(TEST_WORKSPACE);
      expect(await workspaceOf("missing")).toBeUndefined();
    } finally {
      await close();
    }
  });
});
