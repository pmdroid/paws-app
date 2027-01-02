import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, type SQL } from "drizzle-orm";
import { type Q, type Steps } from "./db";
import { jsonText } from "./json-text";
import type { QuestionKind, QuestionStatus } from "./schema-pg";

export type { QuestionKind, QuestionStatus };

export type QuestionRow = {
  id: string;
  itemId: string;
  runId: string | null;
  sessionId: string;
  kind: QuestionKind;
  reason: string | null;
  body: string;
  context: string | null;
  options: string | null;
  status: QuestionStatus;
  answer: string | null;
  answeredBy: string | null;
  answerEventKey: string | null;
  createdAt: number;
  answeredAt: number | null;
  cancelledAt: number | null;
};

function questionColumns(q: Q) {
  const { question } = q.t;
  return {
    id: question.id,
    itemId: question.itemId,
    runId: question.runId,
    sessionId: question.sessionId,
    kind: question.kind,
    reason: question.reason,
    body: question.body,
    context: question.context,
    options: jsonText(question.options) as SQL<string | null>,
    status: question.status,
    answer: question.answer,
    answeredBy: question.answeredBy,
    answerEventKey: question.answerEventKey,
    createdAt: question.createdAt,
    answeredAt: question.answeredAt,
    cancelledAt: question.cancelledAt,
  };
}

export type NewQuestionRow = {
  id: string;
  itemId: string;
  runId: string | null;
  sessionId: string;
  kind: QuestionKind;
  reason: string;
  body: string;
  context: string | null;
  options: readonly unknown[] | null;
  commits?: readonly string[] | null;
  status: Exclude<QuestionStatus, "answered">;
  createdAt: number;
};

export function* insertQuestionRowSteps(q: Q, row: NewQuestionRow) {
  yield* q.exec(
    q.orm
      .insert(q.t.question)
      .values({ ...row, options: row.options === null ? null : row.options }),
  );
}

export function* questionRowByIdSteps(q: Q, id: string): Steps<QuestionRow | null> {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm.select(questionColumns(q)).from(question).where(eq(question.id, id)),
  );
  return row ?? null;
}

export function* openQuestionRowSteps(q: Q, sessionId: string): Steps<QuestionRow | null> {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm
      .select(questionColumns(q))
      .from(question)
      .where(
        and(
          eq(question.sessionId, sessionId),
          eq(question.status, "open"),
          isNull(question.cancelledAt),
        ),
      )
      .orderBy(desc(question.createdAt), desc(question.id))
      .limit(1),
  );
  return row ?? null;
}

export function* askedQuestionRowSteps(
  q: Q,
  runId: string,
  kind: QuestionKind,
): Steps<QuestionRow | null> {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm
      .select(questionColumns(q))
      .from(question)
      .where(
        and(
          eq(question.runId, runId),
          eq(question.kind, kind),
          inArray(question.status, ["open", "queued"]),
          isNull(question.cancelledAt),
        ),
      )
      .orderBy(desc(question.createdAt), desc(question.id))
      .limit(1),
  );
  return row ?? null;
}

export function* itemQuestionStatusSteps(q: Q, itemId: string, reason: string) {
  const { question } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({ status: question.status })
        .from(question)
        .where(and(eq(question.itemId, itemId), eq(question.reason, reason)))
        .orderBy(desc(question.id))
        .limit(1),
    ))?.status ?? null
  );
}

export const REVIEWER_MODEL_REASON = "reviewer_model_conflict";

export function* answeredItemQuestionSteps(q: Q, itemId: string, reason: string, since = 0) {
  const { question: x } = q.t;
  const answered = and(
    eq(x.itemId, itemId),
    eq(x.reason, reason),
    eq(x.status, "answered"),
    gte(x.answeredAt, since),
  );
  const row = yield* q.one(
    q.orm
      .select({ answer: x.answer, options: jsonText(x.options) })
      .from(x)
      .where(answered)
      .orderBy(desc(x.answeredAt))
      .limit(1),
  );
  const answer = (row?.answer ?? "").trim().toLowerCase();
  const options = JSON.parse(row?.options ?? "[]") as (string | { value: string })[];
  const values = options.map((option) => (typeof option === "string" ? option : option.value));
  return values.find((value) => value.toLowerCase() === answer) ?? null;
}

/* Invariant: A question from before Paws saved its commits names none, so Paws asks once more. */
export function* answeredItemQuestionCommitsSteps(
  q: Q,
  itemId: string,
  reason: string,
  answer: string,
) {
  const { question: x } = q.t;
  const answered = and(eq(x.itemId, itemId), eq(x.reason, reason), eq(x.status, "answered"));
  const rows = yield* q.all(
    q.orm.select({ commits: x.commits, answer: x.answer }).from(x).where(answered),
  );
  const wanted = answer.trim().toLowerCase();
  return rows
    .filter((row) => (row.answer ?? "").trim().toLowerCase() === wanted)
    .flatMap((row) => (row.commits ?? []) as string[]);
}

export function* nextQueuedQuestionRowSteps(q: Q, sessionId: string): Steps<QuestionRow | null> {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm
      .select(questionColumns(q))
      .from(question)
      .where(
        and(
          eq(question.sessionId, sessionId),
          eq(question.status, "queued"),
          isNull(question.cancelledAt),
        ),
      )
      .orderBy(asc(question.createdAt), asc(question.id))
      .limit(1),
  );
  return row ?? null;
}

export function* questionEventConsumedSteps(q: Q, sessionId: string, eventKey: string) {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: question.id })
      .from(question)
      .where(and(eq(question.sessionId, sessionId), eq(question.answerEventKey, eventKey))),
  );
  return row !== undefined;
}

type QueuedScope = { itemId: string } | { sessionId: string };

export function* cancelQueuedQuestionsSteps(
  q: Q,
  scope: QueuedScope,
  kind: QuestionKind,
  now: number,
) {
  const { question } = q.t;
  yield* q.exec(
    q.orm
      .update(question)
      .set({ cancelledAt: now })
      .where(
        and(
          "itemId" in scope
            ? eq(question.itemId, scope.itemId)
            : eq(question.sessionId, scope.sessionId),
          eq(question.kind, kind),
          eq(question.status, "queued"),
          isNull(question.cancelledAt),
        ),
      ),
  );
}

export function* amendQuestionRowSteps(
  q: Q,
  id: string,
  amended: { context: string; options: readonly unknown[] },
) {
  const { question } = q.t;
  yield* q.exec(
    q.orm
      .update(question)
      .set({ context: amended.context, options: amended.options })
      .where(eq(question.id, id)),
  );
}

type QuestionAnswerRow = {
  answer: string;
  answeredBy: string;
  answeredAt: number;
  answerEventKey: string | null;
};

function* endApprovalReminderSteps(q: Q, id: string) {
  const w = q.t.waitRecord;
  yield* q.exec(q.orm.delete(w).where(and(eq(w.questionId, id), eq(w.reason, "head_approval"))));
}

export function* markQuestionAnsweredSteps(q: Q, id: string, answer: QuestionAnswerRow) {
  const { question } = q.t;
  const updated = yield* q.all(
    q.orm
      .update(question)
      .set({ status: "answered", ...answer })
      .where(and(eq(question.id, id), eq(question.status, "open"), isNull(question.cancelledAt)))
      .returning({ id: question.id }),
  );
  if (updated.length) yield* endApprovalReminderSteps(q, id);
  return updated.length > 0;
}

export function* setQuestionCancelledSteps(q: Q, id: string, now: number) {
  const { question } = q.t;
  yield* q.exec(q.orm.update(question).set({ cancelledAt: now }).where(eq(question.id, id)));
  yield* endApprovalReminderSteps(q, id);
}

export function* promoteQuestionRowSteps(q: Q, id: string, now: number) {
  const { question } = q.t;
  yield* q.exec(
    q.orm.update(question).set({ status: "open", createdAt: now }).where(eq(question.id, id)),
  );
}

export type ActiveItemQuestion = { id: string; kind: QuestionKind; sessionId: string };

export function* activeItemQuestionsSteps(q: Q, itemId: string): Steps<ActiveItemQuestion[]> {
  const { question } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: question.id, kind: question.kind, sessionId: question.sessionId })
      .from(question)
      .where(
        and(
          eq(question.itemId, itemId),
          inArray(question.status, ["open", "queued"]),
          isNull(question.cancelledAt),
        ),
      ),
  );
}

export type AnsweredReviewDecisionRow = {
  id: string;
  kind: QuestionKind;
  reason: string | null;
  options: string | null;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: number | null;
};

export function* answeredReviewDecisionRowsSteps(
  q: Q,
  itemId: string,
): Steps<AnsweredReviewDecisionRow[]> {
  const { question } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: question.id,
        kind: question.kind,
        reason: question.reason,
        options: jsonText(question.options) as SQL<string | null>,
        answer: question.answer,
        answeredBy: question.answeredBy,
        answeredAt: question.answeredAt,
      })
      .from(question)
      .where(
        and(
          eq(question.itemId, itemId),
          eq(question.status, "answered"),
          isNull(question.cancelledAt),
          isNotNull(question.answer),
          isNotNull(question.answeredBy),
          inArray(question.kind, ["agent", "clarification"]),
        ),
      )
      .orderBy(asc(question.answeredAt), asc(question.id)),
  );
}

export function* recoveryQuestionsSteps(q: Q, runId: string) {
  const { question } = q.t;
  return yield* q.all(
    q.orm
      .select({ body: question.body, answer: question.answer })
      .from(question)
      .where(and(eq(question.runId, runId), inArray(question.status, ["open", "answered"])))
      .orderBy(asc(question.createdAt), asc(question.id)),
  );
}

export function* itemQuestionRowsSteps(q: Q, itemId: string): Steps<QuestionRow[]> {
  const { question } = q.t;
  return yield* q.all(
    q.orm
      .select(questionColumns(q))
      .from(question)
      .where(eq(question.itemId, itemId))
      .orderBy(asc(question.createdAt), asc(question.id)),
  );
}

export function* questionAnswererNameSteps(q: Q, answeredBy: string): Steps<string | null> {
  const { workspaceUser } = q.t;
  const pawsUser = answeredBy.startsWith("paws:") ? answeredBy.slice("paws:".length) : null;
  const row = yield* q.one(
    q.orm
      .select({ name: workspaceUser.name })
      .from(workspaceUser)
      .where(
        pawsUser === null
          ? eq(workspaceUser.linearUserId, answeredBy)
          : eq(workspaceUser.id, pawsUser),
      )
      .limit(1),
  );
  return row?.name ?? null;
}

export function* activeQuestionsWithPrefixSteps(q: Q, prefix: string, id?: string) {
  const t = q.t.question;
  const query = q.orm
    .select({ id: t.id, itemId: t.itemId, reason: t.reason })
    .from(t)
    .where(
      and(
        like(t.reason, prefix + "%"),
        isNull(t.cancelledAt),
        inArray(t.status, ["open", "queued"]),
        id ? eq(t.id, id) : undefined,
      ),
    );
  return yield* q.all(id ? query.for("update") : query);
}
