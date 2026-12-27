import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Delivery, type TaskMode, type WorkItemState } from "../core";
import { type Q, type Db } from "./db";
import { jsonText } from "./json-text";
import { ITEM_DEPENDENCY, listItemBlockerNodesSteps, type DependencyNode } from "./task-blocks";

export type ManagedBlockerItem = {
  state: WorkItemState;
  mode: TaskMode | null;
  cancelRequested: number;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  repository?: string | null;
};

function* delegationHasItemWithoutSnapshotSteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          eq(workItem.delegationId, delegationId),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
          isNotNull(workItem.linearIssueId),
          sql`NOT EXISTS(SELECT 1 FROM work_item_specification p WHERE p.item_id=${workItem.id} AND p.present=0)`,
          sql`NOT EXISTS(SELECT 1 FROM item_dependency_snapshot s WHERE s.item_id=${workItem.id})`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export async function delegationHasItemWithoutSnapshot(
  store: Db,
  delegationId: string,
): Promise<boolean> {
  return store.run((q) => delegationHasItemWithoutSnapshotSteps(q, delegationId));
}

export type ItemDependencyTarget = {
  id: string;
  delegationId: string;
  key: string;
  state: WorkItemState;
  cancelRequested: number;
  mode: TaskMode | null;
  issue: DependencyNode | null;
};

export function* readItemDependencyTargetSteps(q: Q, itemId: string) {
  const { workItem, workItemSpecification, workItemTask } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: workItem.id,
        delegationId: workItem.delegationId,
        key: itemKeySql(workItem),
        state: workItem.state,
        cancelRequested: workItem.cancelRequested,
        mode: workItemTask.mode,
        issueProvider: workItem.issueProvider,
        issueExternalId: workItem.issueExternalId,
      })
      .from(workItem)
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(and(eq(workItem.id, itemId), sql`COALESCE(${workItemSpecification.present},1)=1`)),
  );
  if (!row) return null;
  const { issueProvider, issueExternalId, ...item } = row;
  return {
    ...item,
    state: item.state as WorkItemState,
    mode: item.mode as TaskMode | null,
    issue:
      issueProvider !== null && issueExternalId !== null
        ? { kind: issueProvider, ref: issueExternalId }
        : null,
  } satisfies ItemDependencyTarget;
}

export type DependencyBlockerItem = {
  id: string;
  key: string;
  state: WorkItemState;
  mode: TaskMode | null;
  cancelRequested: number;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  splitClosed: boolean;
};

export function dependencyNodeKey(node: DependencyNode): string {
  return `${node.kind}:${node.ref}`;
}

/* Why: The work items behind each dependency end, oldest first: the work item itself, or every work item that holds the outside issue. An end with no work item is missing from the map. With `forItemId`, an outside issue finds no work started in another workspace than that item's, because two workspaces' sources can use the same issue id. */
export function* listDependencyBlockerItemsSteps(
  q: Q,
  nodes: readonly DependencyNode[],
  forItemId?: string,
) {
  const { remoteMergeFact, workItem, workItemSpecification, workItemTask, workStart } = q.t;
  const own = alias(workStart, "own_start");
  const elsewhere =
    forItemId === undefined
      ? undefined
      : not(
          exists(
            q.orm
              .select({ one: sql`1` })
              .from(workStart)
              .innerJoin(own, eq(own.itemId, forItemId))
              .where(
                and(eq(workStart.itemId, workItem.id), ne(workStart.workspaceId, own.workspaceId)),
              ),
          ),
        );
  const itemIds = nodes.filter((node) => node.kind === ITEM_DEPENDENCY).map((node) => node.ref);
  const issues = nodes.filter((node) => node.kind !== ITEM_DEPENDENCY);
  const found = new Map<string, DependencyBlockerItem[]>();
  if (itemIds.length === 0 && issues.length === 0) return found;
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        key: itemKeySql(workItem),
        state: workItem.state,
        mode: workItemTask.mode,
        cancelRequested: workItem.cancelRequested,
        mergeSha: remoteMergeFact.mergeSha,
        delivery: workItem.delivery,
        deliveredHead: workItem.deliveredHead,
        issueProvider: workItem.issueProvider,
        issueExternalId: workItem.issueExternalId,
      })
      .from(workItem)
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(remoteMergeFact, eq(remoteMergeFact.itemId, workItem.id))
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(
        and(
          sql`COALESCE(${workItemSpecification.present},1)=1`,
          or(
            itemIds.length ? inArray(workItem.id, itemIds) : undefined,
            ...issues.map((node) =>
              and(
                eq(workItem.issueProvider, node.kind),
                eq(workItem.issueExternalId, node.ref),
                elsewhere,
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  const { issueSplit } = q.t;
  const closedSplits =
    rows.length === 0
      ? []
      : yield* q.all(
          q.orm
            .select({ itemId: issueSplit.itemId })
            .from(issueSplit)
            .where(
              and(
                inArray(
                  issueSplit.itemId,
                  rows.map((row) => row.id),
                ),
                isNotNull(issueSplit.closedAt),
              ),
            ),
        );
  const splitClosed = new Set(closedSplits.map((row) => row.itemId));
  const wanted = new Set(itemIds);
  for (const { issueProvider, issueExternalId, ...row } of rows) {
    const item: DependencyBlockerItem = {
      ...row,
      state: row.state as WorkItemState,
      mode: row.mode as TaskMode | null,
      splitClosed: splitClosed.has(row.id),
    };
    const keys = [
      ...(wanted.has(row.id) ? [dependencyNodeKey({ kind: ITEM_DEPENDENCY, ref: row.id })] : []),
      ...(issueProvider !== null && issueExternalId !== null
        ? [dependencyNodeKey({ kind: issueProvider, ref: issueExternalId })]
        : []),
    ];
    for (const key of keys) found.set(key, [...(found.get(key) ?? []), item]);
  }
  return found;
}

/* Why: The landed work items behind what blocked `itemId`, with their last run's checkpoint. An outside issue counts while its edge is stored: closing the issue in its source removes the edge. */
export function* landedItemBlockersSteps(q: Q, itemId: string) {
  const { run, workItem } = q.t;
  const nodes = yield* listItemBlockerNodesSteps(q, { id: itemId });
  const found = yield* listDependencyBlockerItemsSteps(q, nodes, itemId);
  const landed = [...found.values()].flatMap((items) => {
    const latest = items.findLast((item) => item.state !== "cancelled");
    return latest?.state === "merged" || latest?.state === "completed" ? [latest.id] : [];
  });
  if (landed.length === 0) return [];
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        identifier: itemKeySql(workItem),
        checkpoint: jsonText(run.checkpoint),
      })
      .from(workItem)
      .leftJoin(run, eq(run.id, workItem.currentRunId))
      .where(inArray(workItem.id, landed))
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  return rows.map((row) => ({ ...row, checkpoint: row.checkpoint as string | null }));
}
