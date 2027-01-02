import { storedRow } from "./stored-row";
import { and, asc, eq, or, sql } from "drizzle-orm";
import { repositoryIdSql } from "./repository-id";
import { workAt } from "./work-at";
import type { WorkAt, WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import { itemGoesBy, itemKeySql } from "./item-key";

export type KeyedWorkItem = {
  itemId: string;
  key: string;
  state: WorkItemState;
  at: WorkAt | null;
  repository: string | null;
  linearIssueId: string | null;
  issueProvider: string | null;
  sessionKey: string | null;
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
        firstKey: workItem.pawsKey,
        ...{ state: workItem.state, at: workAt(q) },
        bound: sql<string | null>`lower(${repositoryIdSql(workItemRepository)})`,
        requested: workStart.repository,
        proposedBy: workStart.proposedBy,
        startedBy: workStart.startedBy,
        linearIssueId: workItem.linearIssueId,
        issueProvider: workItem.issueProvider,
        sessionKey: workItem.sessionKey,
      })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(
          eq(workStart.workspaceId, workspaceId),
          or(...keys.map((wanted) => itemGoesBy(workItem, wanted))),
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  for (const { bound, requested, firstKey, ...row } of rows) {
    const item = {
      ...storedRow(workItem, row, row.itemId, ["state"]),
      repository: bound ?? requested?.toLowerCase() ?? null,
    };
    if (firstKey !== null) found.set(firstKey, item);
    found.set(row.key, item);
  }
  return found;
}
