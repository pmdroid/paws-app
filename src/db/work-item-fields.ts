import { itemKeySql } from "./item-key";
import { repositoryIdSql } from "./repository-id";
import { and, asc, desc, eq, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { delegationIssueIdSql, LINEAR_PROVIDER, parentTaskKeySql } from "../core";
import { type Q } from "./db";

export function* itemOwnerUserIdSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm.select({ owner: workItem.ownerUserId }).from(workItem).where(eq(workItem.id, itemId)),
  );
  return row?.owner ?? null;
}

export function* setItemBranchNameSteps(q: Q, itemId: string, branchName: string) {
  const { workItem } = q.t;
  yield* q.exec(q.orm.update(workItem).set({ branchName }).where(eq(workItem.id, itemId)));
}

export function* itemContinuedSteps(q: Q, previousItemId: string) {
  const { itemContinuation, workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(itemContinuation)
      .innerJoin(workItem, eq(workItem.id, itemContinuation.itemId))
      .where(
        and(eq(itemContinuation.previousItemId, previousItemId), ne(workItem.state, "cancelled")),
      ),
  );
  return row !== undefined;
}

export function* itemParentTaskKeySteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ taskKey: sql<string | null>`${sql.raw(parentTaskKeySql("work_item"))}` })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  return row?.taskKey ?? null;
}

export function* itemDelegationIssueIdSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        issueId: sql<string | null>`${sql.raw(delegationIssueIdSql("work_item"))}`,
      })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  return row?.issueId ?? null;
}

export function* recentRepositoryNamesSteps(q: Q, limit: number) {
  const { workItem, workItemRepository } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        name: sql<string>`lower(${repositoryIdSql(workItemRepository)})`,
      })
      .from(workItemRepository)
      .innerJoin(workItem, eq(workItem.id, workItemRepository.itemId))
      .orderBy(desc(workItem.createdAt))
      .limit(limit),
  );
  return rows.map((row) => row.name);
}

export function* latestRestartEventSteps(q: Q, itemId: string) {
  const { workItemEvent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        reason: workItemEvent.reason,
        version: workItemEvent.version,
        payloadDigest: workItemEvent.payloadDigest,
      })
      .from(workItemEvent)
      .where(and(eq(workItemEvent.itemId, itemId), eq(workItemEvent.kind, "restart")))
      .orderBy(desc(workItemEvent.id))
      .limit(1),
  );
  return row ? { ...row, reason: row.reason! } : null;
}

export function* branchHeldByOtherItemSteps(q: Q, branchName: string, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItem)
      .where(
        and(
          eq(workItem.branchName, branchName),
          ne(workItem.id, itemId),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function* issueItemsCreatedBySteps(
  q: Q,
  issue: { provider: string; externalId: string },
  createdBy: number,
) {
  const { linearSession, workItem } = q.t;
  const sameIssue = and(
    eq(workItem.issueProvider, issue.provider),
    eq(workItem.issueExternalId, issue.externalId),
  );
  return yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        identifier: itemKeySql(workItem),
        state: workItem.state,
        sessionKey: workItem.sessionKey,
        organizationId: linearSession.organizationId,
      })
      .from(workItem)
      .leftJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .where(
        and(
          issue.provider === LINEAR_PROVIDER
            ? or(sameIssue, eq(workItem.linearIssueId, issue.externalId))
            : sameIssue,
          lte(workItem.createdAt, createdBy),
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
}
