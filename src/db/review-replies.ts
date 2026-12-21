import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";

export type ReviewReplyTarget = "thread" | "review" | "conversation";
export type ReviewReplyOutcome = "fixed" | "answered" | "not_changed" | "unreported";

export type ReviewReplyRecord = {
  id: number;
  itemId: string;
  restartKey: string;
  number: number;
  pullNumber: number;
  target: ReviewReplyTarget;
  commentId: number | null;
  threadId: string | null;
  author: string | null;
  authorBot: boolean;
  excerpt: string;
  recordedAt: number;
  outcome: ReviewReplyOutcome | null;
  reply: string | null;
  reportedAt: number | null;
  repliedAt: number | null;
  resolvedAt: number | null;
};

export type NewReviewReply = Pick<
  ReviewReplyRecord,
  "number" | "pullNumber" | "target" | "commentId" | "threadId" | "author" | "excerpt"
> & { authorBot?: boolean };

type ReviewReplyHandoff = {
  itemId: string;
  restartKey: string;
  replies: readonly NewReviewReply[];
  now: number;
};

export function* recordReviewRepliesSteps(q: Q, input: ReviewReplyHandoff): Steps<void> {
  const { reviewReply } = q.t;
  yield* q.exec(
    q.orm
      .delete(reviewReply)
      .where(
        and(
          eq(reviewReply.itemId, input.itemId),
          isNull(reviewReply.outcome),
          isNull(reviewReply.repliedAt),
        ),
      ),
  );
  for (const reply of input.replies)
    yield* q.exec(
      q.orm
        .insert(reviewReply)
        .values({
          itemId: input.itemId,
          restartKey: input.restartKey,
          number: reply.number,
          pullNumber: reply.pullNumber,
          target: reply.target,
          commentId: reply.commentId,
          threadId: reply.threadId,
          author: reply.author,
          authorBot: reply.authorBot ?? false,
          excerpt: reply.excerpt,
          recordedAt: input.now,
        })
        .onConflictDoNothing({ target: [reviewReply.restartKey, reviewReply.number] }),
    );
}

export async function recordReviewReplies(store: Db, input: ReviewReplyHandoff): Promise<void> {
  await store.run((q) => recordReviewRepliesSteps(q, input));
}

export function* unreportedReviewRepliesSteps(q: Q, itemId: string): Steps<ReviewReplyRecord[]> {
  const { reviewReply } = q.t;
  return (yield* q.all(
    q.orm
      .select()
      .from(reviewReply)
      .where(and(eq(reviewReply.itemId, itemId), isNull(reviewReply.outcome)))
      .orderBy(reviewReply.number),
  )) as ReviewReplyRecord[];
}

export async function unreportedReviewReplies(
  store: Db,
  itemId: string,
): Promise<ReviewReplyRecord[]> {
  return store.run((q) => unreportedReviewRepliesSteps(q, itemId));
}

type ReviewReplyReports = ReadonlyMap<
  number,
  { outcome: Exclude<ReviewReplyOutcome, "unreported">; reply: string }
>;

export function* reportReviewRepliesSteps(
  q: Q,
  itemId: string,
  reports: ReviewReplyReports,
  now: number,
  keepMissing = false,
): Steps<number> {
  const { reviewReply } = q.t;
  let stored = 0;
  for (const open of yield* unreportedReviewRepliesSteps(q, itemId)) {
    const report = reports.get(open.number);
    if (!report && keepMissing) continue;
    stored += (yield* q.all(
      q.orm
        .update(reviewReply)
        .set({
          outcome: report?.outcome ?? "unreported",
          reply: report?.reply ?? null,
          reportedAt: now,
        })
        .where(and(eq(reviewReply.id, open.id), isNull(reviewReply.outcome)))
        .returning({ id: reviewReply.id }),
    )).length;
  }
  return stored;
}

export function* unpostedReviewRepliesSteps(
  q: Q,
  itemId: string,
  pullNumber: number,
): Steps<ReviewReplyRecord[]> {
  const { reviewReply } = q.t;
  return (yield* q.all(
    q.orm
      .select()
      .from(reviewReply)
      .where(
        and(
          eq(reviewReply.itemId, itemId),
          eq(reviewReply.pullNumber, pullNumber),
          isNotNull(reviewReply.outcome),
          isNull(reviewReply.repliedAt),
        ),
      )
      .orderBy(reviewReply.recordedAt, reviewReply.number),
  )) as ReviewReplyRecord[];
}

export async function unpostedReviewReplies(
  store: Db,
  itemId: string,
  pullNumber: number,
): Promise<ReviewReplyRecord[]> {
  return store.run((q) => unpostedReviewRepliesSteps(q, itemId, pullNumber));
}

export function* markReviewReplyPostedSteps(
  q: Q,
  id: number,
  now: number,
  resolved: boolean,
): Steps<void> {
  const { reviewReply } = q.t;
  yield* q.exec(
    q.orm
      .update(reviewReply)
      .set({
        repliedAt: sql`COALESCE(${reviewReply.repliedAt}, ${now})`,
        resolvedAt: resolved ? now : null,
      })
      .where(eq(reviewReply.id, id)),
  );
}
