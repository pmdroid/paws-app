import { expect, test } from "bun:test";
import { delegationHasItemWithoutSnapshot, insertQueuedItem, type Db } from "../src/db";
import { jsonValue, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

function item(db: Db, id: string, delegationId: string, state: string, position: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id,
      delegationId,
      linearIssueId: id,
      linearIdentifier: `DEP-${position + 2}`,
      title: id,
      state,
      branchName: `paws/${id}`,
      position,
      createdAt: 1,
    }),
  );
}

function workspace(db: Db) {
  return seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
}

function snapshot(db: Db, itemId: string) {
  return seed(db, (q) =>
    q.orm.insert(q.t.itemDependencySnapshot).values({
      itemId,
      workspaceId: "workspace",
      generation: 1,
      scope: jsonValue(q, []),
      blockerStates: jsonValue(q, []),
    }),
  );
}

test("a delegation is snapshot-ready only when every active item has a snapshot", async () => {
  const { db, close } = await tempStore();
  try {
    const first = await insertQueuedItem(db, { id: "first", now: 1 });
    await item(db, "second", first.delegationId, "queued", 1);
    await item(db, "done", first.delegationId, "merged", 2);
    await workspace(db);
    expect(await delegationHasItemWithoutSnapshot(db, first.delegationId)).toBe(true);
    await snapshot(db, "first");
    expect(await delegationHasItemWithoutSnapshot(db, first.delegationId)).toBe(true);
    await snapshot(db, "second");
    expect(await delegationHasItemWithoutSnapshot(db, first.delegationId)).toBe(false);
    await item(db, "removed", first.delegationId, "queued", 3);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workItemSpecification)
        .values({ itemId: "removed", hash: "hash", revision: 1, present: 0 }),
    );
    expect(await delegationHasItemWithoutSnapshot(db, first.delegationId)).toBe(false);
  } finally {
    await close();
  }
});
