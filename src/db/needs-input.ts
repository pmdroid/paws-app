import {
  and,
  asc,
  desc,
  gt,
  gte,
  lt,
  lte,
  eq,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
} from "drizzle-orm";
import { LINEAR_PROVIDER, type WorkItemState } from "../core";
import type { Q, Steps } from "./db";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { itemVisibleSql } from "./visible-items";
import { itemKeySql } from "./item-key";
import { ACTIONABLE_MERGE_REASONS, ACTIONABLE_LINK_REASONS, ACTIONABLE_WAIT_KINDS } from "./waits";
import { workspaceMemberSteps, workspaceMemberUsable } from "./workspace";

export type NeedsInputEntry = {
  questionId: string | null;
  itemId: string;
  itemKey: string;
  title: string;
  kind: string;
  reason: string | null;
  askedAt: number;
};

const ENDED = [
  "cancelled",
  "merged",
  "failed",
  "completed",
] as const satisfies readonly WorkItemState[];
export const START_WAIT_KIND = "start";
const LIMIT = 200;

type Reader = { workspaceId: string; userId: string; sessionIds: readonly string[] };

function* visibleWork(q: Q, input: Reader) {
  if (!workspaceMemberUsable(yield* workspaceMemberSteps(q, input.workspaceId, input.userId)))
    return undefined;
  const { workItem, workStart, itemFiledIssue } = q.t;
  const pawsOnly = and(
    isNull(workItem.linearIssueId),
    isNull(workItem.sessionKey),
    or(
      isNull(workItem.issueProvider),
      ne(workItem.issueProvider, LINEAR_PROVIDER),
      itemVisibleSql(workItem, input.sessionIds),
    ),
    or(
      itemVisibleSql(workItem, input.sessionIds),
      notExists(
        q.orm
          .select({ id: itemFiledIssue.itemId })
          .from(itemFiledIssue)
          .where(
            and(
              eq(itemFiledIssue.sourceKind, ITEM_DEPENDENCY),
              eq(itemFiledIssue.sourceRef, workItem.id),
            ),
          ),
      ),
    ),
    notExists(
      q.orm
        .select({ itemId: workStart.itemId })
        .from(workStart)
        .where(
          and(eq(workStart.itemId, workItem.id), ne(workStart.workspaceId, input.workspaceId)),
        ),
    ),
  );
  return input.sessionIds.length === 0
    ? pawsOnly
    : or(pawsOnly, inArray(workItem.sessionKey, [...input.sessionIds]));
}

export function* needsInputSteps(q: Q, input: Reader): Steps<NeedsInputEntry[]> {
  const visible = yield* visibleWork(q, input);
  if (!visible) return [];
  const { question, workItem, mcpStartRequest, workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        questionId: question.id,
        itemId: workItem.id,
        itemKey: itemKeySql(workItem),
        title: workItem.title,
        kind: question.kind,
        reason: question.reason,
        askedAt: question.createdAt,
      })
      .from(question)
      .innerJoin(workItem, eq(workItem.id, question.itemId))
      .where(
        and(
          eq(question.status, "open"),
          isNull(question.cancelledAt),
          or(
            inArray(question.kind, [...ACTIONABLE_WAIT_KINDS]),
            and(eq(question.kind, "ci-help"), inArray(question.reason, ACTIONABLE_MERGE_REASONS)),
            and(eq(question.kind, "link"), inArray(question.reason, [...ACTIONABLE_LINK_REASONS])),
          ),
          or(isNull(question.runId), eq(question.runId, workItem.currentRunId)),
          eq(workItem.ownerUserId, input.userId),
          eq(workItem.cancelRequested, 0),
          notInArray(workItem.state, [...ENDED]),
          visible,
        ),
      )
      .orderBy(asc(question.createdAt), asc(question.id))
      .limit(LIMIT),
  );
  const starts = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        itemKey: itemKeySql(workItem),
        title: workItem.title,
        askedAt: mcpStartRequest.requestedAt,
      })
      .from(mcpStartRequest)
      .innerJoin(workItem, eq(workItem.id, mcpStartRequest.itemId))
      .innerJoin(workStart, eq(workStart.itemId, mcpStartRequest.itemId))
      .where(
        and(
          eq(mcpStartRequest.workspaceId, input.workspaceId),
          eq(mcpStartRequest.userId, input.userId),
          isNull(mcpStartRequest.resolution),
          eq(workStart.version, mcpStartRequest.version),
          eq(workItem.state, "proposed"),
          eq(workItem.cancelRequested, 0),
          visible,
        ),
      )
      .orderBy(asc(mcpStartRequest.requestedAt), asc(mcpStartRequest.itemId))
      .limit(LIMIT),
  );
  return [
    ...rows,
    ...starts.map((start) => ({
      ...start,
      questionId: null,
      kind: START_WAIT_KIND,
      reason: null,
    })),
  ]
    .sort((a, b) => a.askedAt - b.askedAt)
    .slice(0, LIMIT);
}

export function* recentResultsSteps(q: Q, input: Reader, now: number, itemId?: string) {
  const visible = yield* visibleWork(q, input);
  if (!visible) return [];
  const { workItem: item, workItemEvent: event, workResultSeen: seen } = q.t;
  const latest = q.orm
    .select({ id: event.id })
    .from(event)
    .where(
      and(
        eq(event.itemId, item.id),
        eq(event.toState, item.state),
        ne(event.fromState, event.toState),
      ),
    )
    .orderBy(desc(event.version))
    .limit(1);
  return yield* q.all(
    q.orm
      .select({
        itemId: item.id,
        itemKey: itemKeySql(item),
        title: item.title,
        state: item.state,
        endedAt: event.at,
      })
      .from(item)
      .innerJoin(event, eq(event.id, latest))
      .leftJoin(seen, and(eq(seen.itemId, item.id), eq(seen.userId, input.userId)))
      .where(
        and(
          visible,
          eq(item.ownerUserId, input.userId),
          eq(item.cancelRequested, 0),
          itemId === undefined ? undefined : eq(item.id, itemId),
          inArray(item.state, ["failed", "completed", "merged"]),
          gte(event.at, now - 14 * 86_400_000),
          lte(event.at, now),
          or(isNull(seen.seenAt), gt(event.at, seen.seenAt)),
        ),
      )
      .orderBy(desc(event.at), item.id)
      .limit(LIMIT),
  );
}

export function* seeResultSteps(q: Q, input: Reader, itemId: string, endedAt: number) {
  const [result] = yield* recentResultsSteps(q, input, Date.now(), itemId);
  if (!result || result.endedAt !== endedAt) return;
  const { workResultSeen: seen } = q.t;
  yield* q.exec(
    q.orm
      .insert(seen)
      .values({ userId: input.userId, itemId, seenAt: endedAt })
      .onConflictDoUpdate({
        target: [seen.userId, seen.itemId],
        set: { seenAt: endedAt },
        setWhere: lt(seen.seenAt, endedAt),
      }),
  );
}
