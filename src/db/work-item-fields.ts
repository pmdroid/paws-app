import { itemKeySql, pawsSessionIdOf } from "./item-key";
import { and, asc, desc, eq, isNull, lte, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { delegationIssueIdSql, LINEAR_PROVIDER, parentTaskKeySql } from "../core";
import { type Q } from "./db";
import { hasTableSteps } from "./linear-session-url";

export function* itemOwnerUserIdSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm.select({ owner: workItem.ownerUserId }).from(workItem).where(eq(workItem.id, itemId)),
  );
  return row?.owner ?? null;
}

export function* assignUnownedItemSteps(q: Q, itemId: string, ownerUserId: string) {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ ownerUserId })
      .where(and(eq(workItem.id, itemId), isNull(workItem.ownerUserId))),
  );
}

export function* setItemBranchNameSteps(q: Q, itemId: string, branchName: string) {
  const { workItem } = q.t;
  yield* q.exec(q.orm.update(workItem).set({ branchName }).where(eq(workItem.id, itemId)));
}

export function* clearItemRecoverySteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ cancelRequested: 0, recoveryAttempts: 0 })
      .where(eq(workItem.id, itemId)),
  );
}

export function* bumpItemVersionSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ version: sql`${workItem.version} + 1` })
      .where(eq(workItem.id, itemId)),
  );
}

type SessionMove = { delegationId: string; from: string; to: string };

export function* moveDelegationSessionSteps(q: Q, move: SessionMove) {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ sessionKey: move.to, sessionId: pawsSessionIdOf(move.to) })
      .where(and(eq(workItem.delegationId, move.delegationId), eq(workItem.sessionKey, move.from))),
  );
}

export function* issueOpenInOtherSessionSteps(q: Q, issueId: string, sessionId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItem)
      .where(
        and(
          eq(workItem.linearIssueId, issueId),
          ne(workItem.sessionKey, sessionId),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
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

export function* listItemIdsSteps(q: Q, includeArchived: boolean) {
  const { workItem, workItemSpecification } = q.t;
  const archived =
    !includeArchived && (yield* hasTableSteps(q, "work_item_specification"))
      ? notExists(
          q.orm
            .select({ one: sql`1` })
            .from(workItemSpecification)
            .where(
              and(
                eq(workItemSpecification.itemId, workItem.id),
                eq(workItemSpecification.present, 0),
              ),
            ),
        )
      : undefined;
  const rows = yield* q.all(q.orm.select({ id: workItem.id }).from(workItem).where(archived));
  return rows.map((row) => row.id);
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
        name: sql<string>`lower(${workItemRepository.owner} || '/' || ${workItemRepository.repo})`,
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
      .select({ reason: workItemEvent.reason, version: workItemEvent.version })
      .from(workItemEvent)
      .where(and(eq(workItemEvent.itemId, itemId), eq(workItemEvent.kind, "restart")))
      .orderBy(desc(workItemEvent.id))
      .limit(1),
  );
  return row ? { reason: row.reason!, version: row.version } : null;
}

/** The parent task key of the delegation's first item. */
export function* delegationParentTaskKeySteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ taskKey: sql<string | null>`${sql.raw(parentTaskKeySql("work_item"))}` })
      .from(workItem)
      .where(eq(workItem.delegationId, delegationId))
      .orderBy(asc(workItem.createdAt), asc(workItem.position), asc(workItem.id))
      .limit(1),
  );
  return row?.taskKey ?? null;
}

/** Whether an item other than `itemId` that has not ended is on this branch. */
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

/** Every item delegated from this Linear issue, newest first. */
export function* itemsForLinearIssueSteps(q: Q, issueId: string) {
  const { workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: workItem.id, state: workItem.state, createdAt: workItem.createdAt })
      .from(workItem)
      .where(eq(workItem.linearIssueId, issueId))
      .orderBy(desc(workItem.createdAt), asc(workItem.id)),
  );
}

/** The issue's items created by `createdBy`, oldest first, with each one's Linear organization. */
/**
 * The work items of one source issue created by `createdBy`, oldest first. A Linear issue also
 * matches by its Linear id, which every Linear item has.
 */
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
