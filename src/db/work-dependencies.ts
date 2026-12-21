import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import { itemKeySql } from "./item-key";
import { ITEM_DEPENDENCY } from "./task-blocks";

export type KeyedWorkItem = {
  itemId: string;
  key: string;
  state: WorkItemState;
  repository: string | null;
  proposedBy: string;
  startedBy: string | null;
};

export function* keyedWorkItemsSteps(
  q: Q,
  workspaceId: string,
  keys: readonly string[],
): Steps<Map<string, KeyedWorkItem>> {
  const found = new Map<string, KeyedWorkItem>();
  if (keys.length === 0) return found;
  const { workItem, workItemRepository, workStart } = q.t;
  const key = itemKeySql(workItem);
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        key,
        state: workItem.state,
        bound: sql<
          string | null
        >`lower(${workItemRepository.owner} || '/' || ${workItemRepository.repo})`,
        requested: workStart.repository,
        proposedBy: workStart.proposedBy,
        startedBy: workStart.startedBy,
      })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(and(eq(workStart.workspaceId, workspaceId), inArray(key, [...keys])))
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  for (const { bound, requested, ...row } of rows)
    found.set(row.key, {
      ...row,
      state: row.state as WorkItemState,
      repository: bound ?? requested?.toLowerCase() ?? null,
    });
  return found;
}

export function* openItemBlockersSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<{ blocked: string; blocker: string }[]> {
  if (itemIds.length === 0) return [];
  const { workDependency, workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({ blocked: workDependency.blockedRef, blocker: workDependency.blockerRef })
      .from(workDependency)
      .innerJoin(workItem, eq(workItem.id, workDependency.blockedRef))
      .where(
        and(
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          eq(workDependency.blockerKind, ITEM_DEPENDENCY),
          inArray(workDependency.blockedRef, [...itemIds]),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
        ),
      ),
  );
}
