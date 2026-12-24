import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";

/** The key of the watch record that holds what both paths send for an item. */
export const linearWatchItemKey = (itemId: string) => `sends:${itemId}`;

/**
 * Work of the workspace that ended on the old Linear path, has nothing left to send and has no
 * comparison of its sends yet, the longest ended first.
 */
export function* linearWatchDueItemsSteps(
  q: Q,
  input: { workspaceId: string; endedAfter: number; endedBefore: number; limit: number },
): Steps<string[]> {
  const { linearSession, linearWatchRecord, outbox, workItem, workItemEvent, workspace } = q.t;
  const one = { one: sql`1` };
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id, endedAt: sql<number>`max(${workItemEvent.at})` })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .innerJoin(
        workItemEvent,
        and(eq(workItemEvent.itemId, workItem.id), eq(workItemEvent.toState, workItem.state)),
      )
      .where(
        and(
          eq(workspace.id, input.workspaceId),
          isNotNull(workItem.linearIssueId),
          isNull(workItem.issueInstance),
          inArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
          gte(workItemEvent.at, input.endedAfter),
          lte(workItemEvent.at, input.endedBefore),
          notExists(
            q.orm
              .select(one)
              .from(linearWatchRecord)
              .where(eq(linearWatchRecord.dedupeKey, sql`'sends:' || ${workItem.id}`)),
          ),
          notExists(
            q.orm
              .select(one)
              .from(outbox)
              .where(
                and(
                  eq(outbox.target, "linear"),
                  eq(outbox.orderingKey, workItem.sessionKey),
                  eq(outbox.status, "pending"),
                ),
              ),
          ),
        ),
      )
      .groupBy(workItem.id)
      .orderBy(asc(sql`max(${workItemEvent.at})`))
      .limit(input.limit),
  );
  return rows.map((row) => row.id);
}

/** What Paws stored about an item's session, and what the old path queued for Linear from it. */
export function* linearWatchItemSteps(q: Q, itemId: string, limit: number) {
  const { itemPullRequest, outbox, question, sessionActivity, workItem, workItemEvent } = q.t;
  const item = yield* q.one(
    q.orm
      .select({
        id: workItem.id,
        sessionKey: workItem.sessionKey,
        issueId: workItem.linearIssueId,
        issueKey: workItem.linearIdentifier,
        title: workItem.title,
        createdAt: workItem.createdAt,
        pullUrl: itemPullRequest.pullUrl,
        pullNumber: itemPullRequest.pullNumber,
        pullOpenedAt: itemPullRequest.openedAt,
      })
      .from(workItem)
      .leftJoin(itemPullRequest, eq(itemPullRequest.itemId, workItem.id))
      .where(eq(workItem.id, itemId)),
  );
  if (!item || item.sessionKey === null || item.issueId === null) return null;
  const { sessionKey, issueId } = item;
  const changes = yield* q.all(
    q.orm
      .select()
      .from(workItemEvent)
      .where(eq(workItemEvent.itemId, itemId))
      .orderBy(asc(workItemEvent.version))
      .limit(limit),
  );
  const entries = yield* q.all(
    q.orm
      .select()
      .from(sessionActivity)
      .where(eq(sessionActivity.itemId, itemId))
      .orderBy(asc(sessionActivity.id))
      .limit(limit),
  );
  const questions = yield* q.all(
    q.orm
      .select()
      .from(question)
      .where(and(eq(question.itemId, itemId), isNull(question.cancelledAt)))
      .orderBy(asc(question.createdAt))
      .limit(limit),
  );
  const queued = yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(and(eq(outbox.target, "linear"), eq(outbox.orderingKey, sessionKey)))
      .orderBy(asc(outbox.id))
      .limit(limit),
  );
  return { ...item, sessionKey, issueId, changes, entries, questions, queued };
}

export type LinearWatchItem = NonNullable<
  ReturnType<typeof linearWatchItemSteps> extends Steps<infer T> ? T : never
>;

export function* pruneLinearWatchSteps(q: Q, before: number): Steps<void> {
  const { linearWatchRecord } = q.t;
  yield* q.exec(q.orm.delete(linearWatchRecord).where(lt(linearWatchRecord.receivedAt, before)));
}
