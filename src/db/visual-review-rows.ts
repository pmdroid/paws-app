import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { RecordedApproval } from "../core";
import { type Q, type Steps } from "./db";
import { jsonText } from "./json-text";
import type { VisualReviewKind, VisualReviewOutcome } from "./schema-pg";

export type { VisualReviewKind, VisualReviewOutcome };

export type VisualReviewRow = {
  question_id: string;
  item_id: string;
  check_id: string;
  evidence_ids: string;
  created_at: number;
  kind: VisualReviewKind;
  outcome: VisualReviewOutcome | null;
  answered_by: string | null;
  answered_at: number | null;
  feedback: string | null;
  head_commit: string | null;
  approval: string | null;
};

export type NewVisualReviewRow = {
  questionId: string;
  itemId: string;
  checkId: string;
  evidenceIds: readonly string[];
  createdAt: number;
  kind?: VisualReviewKind;
  headCommit?: string | null;
  approval?: RecordedApproval;
};

function rowColumns(q: Q) {
  const v = q.t.visualReview;
  return {
    question_id: v.questionId,
    item_id: v.itemId,
    check_id: v.checkId,
    evidence_ids: jsonText(v.evidenceIds),
    created_at: v.createdAt,
    kind: v.kind,
    outcome: v.outcome,
    answered_by: v.answeredBy,
    answered_at: v.answeredAt,
    feedback: v.feedback,
    head_commit: v.headCommit,
    approval: jsonText(v.approval) as SQL<string | null>,
  };
}

function answeredFirst(q: Q, direction: "ASC" | "DESC"): SQL[] {
  const v = q.t.visualReview;
  const nulls = direction === "ASC" ? sql`NULLS FIRST` : sql`NULLS LAST`;
  return [
    sql`${v.answeredAt} ${sql.raw(direction)} ${nulls}`,
    sql`${v.createdAt} ${sql.raw(direction)}`,
    sql`${v.questionId} ${sql.raw(direction)}`,
  ];
}

export function* insertVisualReviewRowSteps(q: Q, row: NewVisualReviewRow) {
  yield* q.exec(
    q.orm.insert(q.t.visualReview).values({
      questionId: row.questionId,
      itemId: row.itemId,
      checkId: row.checkId,
      evidenceIds: row.evidenceIds,
      createdAt: row.createdAt,
      ...(row.kind === undefined ? {} : { kind: row.kind }),
      headCommit: row.headCommit ?? null,
      approval: row.approval ?? null,
    }),
  );
}

export function* visualReviewRowSteps(
  q: Q,
  questionId: string,
): Steps<VisualReviewRow | undefined> {
  const v = q.t.visualReview;
  return yield* q.one(q.orm.select(rowColumns(q)).from(v).where(eq(v.questionId, questionId)));
}

export function* recordVisualReviewAnswerRowSteps(
  q: Q,
  questionId: string,
  answer: {
    outcome: VisualReviewOutcome;
    answeredBy: string;
    now: number;
    feedback?: string;
    headCommit?: string;
  },
) {
  const v = q.t.visualReview;
  yield* q.exec(
    q.orm
      .update(v)
      .set({
        outcome: answer.outcome,
        answeredBy: answer.answeredBy,
        answeredAt: answer.now,
        feedback: answer.feedback ?? null,
        headCommit: answer.headCommit ?? null,
      })
      .where(eq(v.questionId, questionId)),
  );
}

export function* itemVisualReviewRowsSteps(
  q: Q,
  itemId: string,
  outcomes: readonly VisualReviewOutcome[],
  reviewsOnly: boolean,
): Steps<VisualReviewRow[]> {
  const v = q.t.visualReview;
  return (yield* q.all(
    q.orm
      .select(rowColumns(q))
      .from(v)
      .where(
        and(
          eq(v.itemId, itemId),
          inArray(v.outcome, [...outcomes]),
          reviewsOnly ? eq(v.kind, "review") : undefined,
        ),
      )
      .orderBy(...answeredFirst(q, "ASC")),
  )) as VisualReviewRow[];
}

export function* visualReviewRoundCountsSteps(q: Q, itemId: string, checkId: string) {
  const v = q.t.visualReview;
  const rows = yield* q.all(
    q.orm
      .select({ kind: v.kind, outcome: v.outcome })
      .from(v)
      .where(and(eq(v.itemId, itemId), eq(v.checkId, checkId))),
  );
  return {
    changes: rows.filter((row) => row.kind === "review" && row.outcome === "changes_requested")
      .length,
    continued: rows.filter((row) => row.kind === "continue" && row.outcome === "continued").length,
  };
}

export function* lastVisualReviewFeedbackRowSteps(q: Q, itemId: string, checkId: string) {
  const v = q.t.visualReview;
  const row = yield* q.one(
    q.orm
      .select({ questionId: v.questionId, feedback: v.feedback })
      .from(v)
      .where(
        and(
          eq(v.itemId, itemId),
          eq(v.checkId, checkId),
          eq(v.kind, "review"),
          eq(v.outcome, "changes_requested"),
        ),
      )
      .orderBy(...answeredFirst(q, "DESC"))
      .limit(1),
  );
  return row ?? null;
}

/* Why: Reviews without a saved approval come from an older Paws, which asked in another way. */
export function* oldVisualReviewsWaitingSteps(q: Q): Steps<string[]> {
  const v = q.t.visualReview;
  const { question } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ questionId: v.questionId })
      .from(v)
      .innerJoin(question, eq(question.id, v.questionId))
      .where(
        and(
          eq(v.kind, "review"),
          isNull(v.outcome),
          isNull(v.approval),
          inArray(question.status, ["open", "queued"]),
        ),
      )
      .orderBy(v.createdAt, v.questionId),
  );
  return rows.map((row) => row.questionId);
}
