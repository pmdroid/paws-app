import { storedRow } from "./stored-row";
import { pullComment as pullCommentTable, type PullCommentOutcome } from "./schema-pg";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q, type Db } from "./db";
import { emitJobReady, enqueueJobOnceSteps } from "./jobs";
import { jsonField } from "./json-text";

export type { PullCommentOutcome };

export type PullCommentSource = "review" | "inline" | "conversation";

export type PullCommentRecord = {
  source: PullCommentSource;
  commentId: number;
  itemId: string;
  pullNumber: number;
  reviewId: number | null;
  author: string | null;
  body: string;
  path: string | null;
  line: number | null;
  receivedAt: number;
  handledAt: number | null;
  outcome: PullCommentOutcome | null;
};

type Row = Q["t"]["pullComment"]["$inferSelect"];

export const PULL_COMMENT_SETTLE_MS = 60_000;
export const PULL_COMMENT_MAX_SETTLE_MS = 5 * 60_000;

export type PullFeedbackWait = {
  quietMs: number;
  maxMs: number;
};
export const DEFAULT_PULL_FEEDBACK_WAIT: PullFeedbackWait = {
  quietMs: PULL_COMMENT_SETTLE_MS,
  maxMs: PULL_COMMENT_MAX_SETTLE_MS,
};
export const PULL_REVIEW_CHECK_MAX_WAIT_MS = 15 * 60_000;

export type ReviewCheckWait = { head: string; names: string[] };

export function least(q: Q, ...values: SQL[]): SQL<number> {
  return sql`${sql.raw("LEAST")}(${sql.join(values, sql`, `)})`;
}

export function greatest(q: Q, ...values: SQL[]): SQL<number> {
  return sql`${sql.raw("GREATEST")}(${sql.join(values, sql`, `)})`;
}

export function* deferPullFeedbackSteps(
  q: Q,
  itemId: string,
  receivedAt: number,
  wait: PullFeedbackWait = DEFAULT_PULL_FEEDBACK_WAIT,
) {
  const { job } = q.t;
  const moved = yield* q.all(
    q.orm
      .update(job)
      .set({
        runAt: least(
          q,
          greatest(q, sql`${job.runAt}`, sql`${receivedAt + wait.quietMs}`),
          sql`${job.createdAt} + ${Math.max(wait.maxMs, wait.quietMs)}`,
        ),
      })
      .where(and(eq(job.status, "pending"), pullFeedbackJobs(q, itemId)))
      .returning({ id: job.id }),
  );
  return moved.length;
}

function pullFeedbackJobs(q: Q, itemId: string) {
  const { job } = q.t;
  return or(
    and(
      eq(job.queue, JOB_KIND.pullComments),
      eq(jsonField(job.payload, "pullCommentsFor"), itemId),
    ),
    and(eq(job.queue, JOB_KIND.pullReview), openReviewJobs(q, itemId)),
  );
}

export function openReviewJobs(q: Q, itemId: string): SQL {
  const { job, pullReview } = q.t;
  return inArray(
    job.jobKey,
    q.orm
      .select({ key: sql<string>`'pull-review:' || ${pullReview.reviewId}` })
      .from(pullReview)
      .where(and(eq(pullReview.itemId, itemId), isNull(pullReview.handledAt))),
  );
}

export function* recordPullCommentSteps(
  q: Q,
  comment: Omit<PullCommentRecord, "handledAt" | "outcome">,
  wait: PullFeedbackWait = DEFAULT_PULL_FEEDBACK_WAIT,
) {
  const { pullComment } = q.t;
  const inserted = yield* q.all(
    q.orm
      .insert(pullComment)
      .values({
        source: comment.source,
        commentId: comment.commentId,
        itemId: comment.itemId,
        pullNumber: comment.pullNumber,
        reviewId: comment.reviewId,
        author: comment.author,
        body: comment.body,
        path: comment.path,
        line: comment.line,
        receivedAt: comment.receivedAt,
      })
      .onConflictDoNothing({ target: [pullComment.source, pullComment.commentId] })
      .returning({ commentId: pullComment.commentId }),
  );
  if (inserted.length === 0) return { recorded: false, enqueued: false };
  const enqueued = yield* gatherPullFeedbackSteps(
    q,
    comment.itemId,
    comment.receivedAt,
    wait,
    `pull-comments:${comment.itemId}:${comment.source}:${comment.commentId}`,
  );
  return { recorded: true, enqueued };
}

export async function recordPullComment(
  store: Db,
  comment: Omit<PullCommentRecord, "handledAt" | "outcome">,
  wait: PullFeedbackWait = DEFAULT_PULL_FEEDBACK_WAIT,
): Promise<boolean> {
  const { recorded, enqueued } = await store.run((q) => recordPullCommentSteps(q, comment, wait));
  if (enqueued) emitJobReady(store);
  return recorded;
}

export function* gatherPullFeedbackSteps(
  q: Q,
  itemId: string,
  receivedAt: number,
  wait: PullFeedbackWait,
  jobKey: string,
) {
  const { job } = q.t;
  yield* deferPullFeedbackSteps(q, itemId, receivedAt, wait);
  const gathering = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.pullComments),
          eq(job.status, "pending"),
          eq(jsonField(job.payload, "pullCommentsFor"), itemId),
        ),
      ),
  );
  if ((gathering?.n ?? 0) > 0) return false;
  const { inserted } = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.pullComments,
    jobKey,
    payload: { pullCommentsFor: itemId },
    runAt: receivedAt + wait.quietMs,
    now: receivedAt,
  });
  return inserted;
}

export function* pullFeedbackDueSteps(q: Q, itemId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runAt: job.runAt })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.pullComments),
          eq(job.status, "pending"),
          eq(jsonField(job.payload, "pullCommentsFor"), itemId),
        ),
      ),
  );
  return row === undefined ? null : Number(row.runAt);
}

export function* pendingPullCommentsSteps(q: Q, itemId: string) {
  const { pullComment } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(pullComment)
      .where(and(eq(pullComment.itemId, itemId), isNull(pullComment.handledAt)))
      .orderBy(asc(pullComment.receivedAt), asc(pullComment.commentId)),
  );
  return rows.map(mapRow);
}

export function* commentsWaitingLineSteps(q: Q, itemId: string) {
  const pending = yield* pendingPullCommentsSteps(q, itemId);
  const pull = pending.at(-1)?.pullNumber;
  if (pull === undefined) return null;
  const n = pending.filter((comment) => comment.pullNumber === pull).length;
  return n === 1
    ? `1 new review comment on #${pull} is waiting. Your answer starts a round that includes it.`
    : `${n} new review comments on #${pull} are waiting. Your answer starts a round that includes them.`;
}

export async function pendingPullComments(store: Db, itemId: string): Promise<PullCommentRecord[]> {
  return store.run((q) => pendingPullCommentsSteps(q, itemId));
}

export function* settlePullCommentsSteps(
  q: Q,
  comments: readonly Pick<PullCommentRecord, "source" | "commentId">[],
  outcome: PullCommentOutcome,
  now: number,
) {
  const { pullComment } = q.t;
  let settledCount = 0;
  for (const comment of comments)
    settledCount += (yield* q.all(
      q.orm
        .update(pullComment)
        .set({ handledAt: now, outcome })
        .where(
          and(
            eq(pullComment.source, comment.source),
            eq(pullComment.commentId, comment.commentId),
            isNull(pullComment.handledAt),
          ),
        )
        .returning({ commentId: pullComment.commentId }),
    )).length;
  return settledCount;
}

export async function settlePullComments(
  store: Db,
  comments: readonly Pick<PullCommentRecord, "source" | "commentId">[],
  outcome: PullCommentOutcome,
  now: number,
): Promise<number> {
  return store.run((q) => settlePullCommentsSteps(q, comments, outcome, now));
}

function mapRow(row: Row): PullCommentRecord {
  storedRow(pullCommentTable, row, row.commentId);
  return {
    source: row.source as PullCommentSource,
    commentId: row.commentId,
    itemId: row.itemId,
    pullNumber: row.pullNumber,
    reviewId: row.reviewId,
    author: row.author,
    body: row.body,
    path: row.path,
    line: row.line,
    receivedAt: row.receivedAt,
    handledAt: row.handledAt,
    outcome: row.outcome,
  };
}

export function* commentingAppsSteps(q: Q, owner: string, repo: string) {
  const { pullComment, workItemRepository } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ login: sql<string>`lower(${pullComment.author})` })
      .from(pullComment)
      .innerJoin(workItemRepository, eq(workItemRepository.itemId, pullComment.itemId))
      .where(
        and(
          sql`lower(${workItemRepository.owner}) = lower(${owner})`,
          sql`lower(${workItemRepository.repo}) = lower(${repo})`,
          sql`lower(${pullComment.author}) LIKE '%[bot]'`,
        ),
      ),
  );
  return rows.map((row) => row.login.slice(0, -"[bot]".length));
}

export function* pullReviewCheckWaitSteps(q: Q, itemId: string) {
  const { job } = q.t;
  const reviewChecks = jsonField(job.payload, "reviewChecks");
  const row = yield* q.one(
    q.orm
      .select({ wait: reviewChecks })
      .from(job)
      .where(
        and(
          inArray(job.status, ["pending", "running"]),
          sql`${reviewChecks} IS NOT NULL`,
          pullFeedbackJobs(q, itemId),
        ),
      )
      .orderBy(desc(job.id))
      .limit(1),
  );
  if (!row?.wait) return null;
  const wait = JSON.parse(row.wait) as Partial<ReviewCheckWait>;
  return typeof wait.head === "string" && Array.isArray(wait.names)
    ? { head: wait.head, names: wait.names.filter((name) => typeof name === "string") }
    : null;
}

export function* openItemIdForPullSteps(q: Q, owner: string, repo: string, pullNumber: number) {
  const { itemPullRequest, workItem, workItemRepository } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .innerJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .innerJoin(itemPullRequest, eq(itemPullRequest.itemId, workItem.id))
      .where(
        and(
          sql`lower(${workItemRepository.owner}) = lower(${owner})`,
          sql`lower(${workItemRepository.repo}) = lower(${repo})`,
          eq(itemPullRequest.pullNumber, pullNumber),
          notInArray(workItem.state, ["cancelled", "merged", "completed", "failed", "manual"]),
        ),
      )
      .orderBy(desc(workItem.createdAt))
      .limit(1),
  );
  return row?.id ?? null;
}
