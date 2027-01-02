import type { Work } from "../core";
import { workAt } from "./work-at";
import { asc, eq } from "drizzle-orm";
import { type Db, type Q } from "./db";
import { itemKeySql } from "./item-key";

export type WorkGroupChild = { id: string; position: number } & Work;

export function* listWorkGroupChildrenSteps(q: Q, parentItemId: string) {
  const { workItem } = q.t;
  return (yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        position: workItem.position,
        ...{ state: workItem.state, at: workAt(q) },
      })
      .from(workItem)
      .where(eq(workItem.parentItemId, parentItemId))
      .orderBy(asc(workItem.position), asc(workItem.createdAt), asc(workItem.id)),
  )) satisfies WorkGroupChild[];
}

export function listWorkGroupChildren(store: Db, parentItemId: string): Promise<WorkGroupChild[]> {
  return store.run((q) => listWorkGroupChildrenSteps(q, parentItemId));
}

/* Why: Puts `itemId` in the group of `parentItemId`, or takes it out of its group when the parent is null. Refuses an unknown item or parent, an item that would be its own parent, and a parent that is already inside the item's own group. */
export function* setWorkGroupParentSteps(
  q: Q,
  itemId: string,
  parentItemId: string | null,
  position?: number,
) {
  const { workItem } = q.t;
  if (parentItemId === itemId) throw new Error(`work item ${itemId} can't be its own parent`);
  const found = yield* q.one(
    q.orm.select({ id: workItem.id }).from(workItem).where(eq(workItem.id, itemId)),
  );
  if (!found) throw new Error(`unknown work item ${itemId}`);
  // Invariant: Saving refuses every loop, so walking up from the new parent always ends.
  for (let next = parentItemId; next !== null;) {
    if (next === itemId) throw new Error(`work item ${itemId} is already above ${parentItemId}`);
    const row = yield* q.one(
      q.orm.select({ parent: workItem.parentItemId }).from(workItem).where(eq(workItem.id, next)),
    );
    if (!row) throw new Error(`unknown parent work item ${next}`);
    next = row.parent;
  }
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ parentItemId, ...(position === undefined ? {} : { position }) })
      .where(eq(workItem.id, itemId)),
  );
}

export function setWorkGroupParent(
  store: Db,
  itemId: string,
  parentItemId: string | null,
): Promise<void> {
  return store.transaction((q) => setWorkGroupParentSteps(q, itemId, parentItemId));
}

export function* workItemParentSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: workItem.parentItemId }).from(workItem).where(eq(workItem.id, itemId)),
  );
  if (!row?.id) return null;
  const parent = yield* q.one(
    q.orm
      .select({ id: workItem.id, key: itemKeySql(workItem), state: workItem.state })
      .from(workItem)
      .where(eq(workItem.id, row.id)),
  );
  return parent ?? null;
}
