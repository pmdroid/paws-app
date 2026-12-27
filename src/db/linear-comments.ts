import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";

export type LinearCommentState =
  | "received"
  | "queued"
  | "delivered"
  | "answered"
  | "ignored"
  | "rejected"
  | "removed";

type LinearCommentAuthority = "person" | "agent";
export type LinearCommentVia = "brief" | "follow_up" | "restart" | "answer";

export type LinearCommentReceipt = {
  commentId: string;
  issueId: string;
  organizationId: string | null;
  teamId: string | null;
  authorId: string | null;
  actorId: string | null;
  actorType: string | null;
  botActor: string | null;
  onBehalfOf: string | null;
  parentId: string | null;
  body: string;
  createdAtMs: number;
  updatedAtMs: number;
  removed: boolean;
  source: "webhook" | "poll";
};

type LinearCommentRecord = Omit<LinearCommentReceipt, "removed"> & {
  receivedAt: number;
  edited: boolean;
  removedAt: number | null;
  state: LinearCommentState;
  reason: string | null;
  authority: LinearCommentAuthority | null;
  itemId: string | null;
  sessionId: string | null;
  generation: number | null;
  itemVersion: number | null;
  via: LinearCommentVia | null;
  settledAt: number | null;
};

export type LinearCommentChange = "inserted" | "updated" | "removed" | "unchanged";

const OPEN_STATES: readonly LinearCommentState[] = ["received", "queued"];

function* getLinearCommentSteps(q: Q, commentId: string): Steps<LinearCommentRecord | null> {
  const { linearComment } = q.t;
  const row = yield* q.one(
    q.orm.select().from(linearComment).where(eq(linearComment.commentId, commentId)),
  );
  return row === undefined ? null : mapRow(row);
}

export async function getLinearComment(
  store: Db,
  commentId: string,
): Promise<LinearCommentRecord | null> {
  return store.run((q) => getLinearCommentSteps(q, commentId));
}

type LinearCommentOutcome = {
  state: Exclude<LinearCommentState, "received" | "queued">;
  reason?: string;
  now: number;
};

function* settleLinearCommentsSteps(
  q: Q,
  commentIds: readonly string[],
  outcome: LinearCommentOutcome,
): Steps<void> {
  const { linearComment } = q.t;
  for (const commentId of commentIds)
    yield* q.exec(
      q.orm
        .update(linearComment)
        .set({
          state: outcome.state,
          reason: sql`COALESCE(${outcome.reason ?? null}, ${linearComment.reason})`,
          settledAt: outcome.now,
        })
        .where(
          and(
            eq(linearComment.commentId, commentId),
            inArray(linearComment.state, [...OPEN_STATES]),
          ),
        ),
    );
}

export async function settleLinearComments(
  store: Db,
  commentIds: readonly string[],
  outcome: LinearCommentOutcome,
): Promise<void> {
  await store.transaction((q) => settleLinearCommentsSteps(q, commentIds, outcome));
}

export function* pendingLinearCommentsSteps(q: Q, itemId: string): Steps<LinearCommentRecord[]> {
  const { linearComment } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(linearComment)
      .where(and(eq(linearComment.itemId, itemId), eq(linearComment.state, "queued")))
      .orderBy(asc(linearComment.createdAtMs), asc(linearComment.commentId)),
  );
  return rows.map(mapRow);
}

function mapRow(row: Q["t"]["linearComment"]["$inferSelect"]): LinearCommentRecord {
  return {
    commentId: row.commentId,
    issueId: row.issueId,
    organizationId: row.organizationId,
    teamId: row.teamId,
    authorId: row.authorId,
    actorId: row.actorId,
    actorType: row.actorType,
    botActor: row.botActor,
    onBehalfOf: row.onBehalfOf,
    parentId: row.parentId,
    body: row.body,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
    receivedAt: row.receivedAt,
    source: row.source as LinearCommentReceipt["source"],
    edited: row.edited === 1,
    removedAt: row.removedAt,
    state: row.state as LinearCommentState,
    reason: row.reason,
    authority: row.authority as LinearCommentAuthority | null,
    itemId: row.itemId,
    sessionId: row.sessionId,
    generation: row.generation,
    itemVersion: row.itemVersion,
    via: row.via as LinearCommentVia | null,
    settledAt: row.settledAt,
  };
}
