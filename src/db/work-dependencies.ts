import { storedRow } from "./stored-row";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { repositoryIdSql } from "./repository-id";
import type { WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import { itemKeySql } from "./item-key";

export type KeyedWorkItem = {
  itemId: string;
  key: string;
  state: WorkItemState;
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
        state: workItem.state,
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
      .where(and(eq(workStart.workspaceId, workspaceId), inArray(key, [...keys])))
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  for (const { bound, requested, ...row } of rows)
    found.set(row.key, {
      ...storedRow(workItem, row, row.itemId, ["state"]),
      repository: bound ?? requested?.toLowerCase() ?? null,
    });
  return found;
}
