import { and, asc, eq, isNull, notInArray, sql, type SQLWrapper } from "drizzle-orm";
import { type Q } from "./db";
import { jsonField, jsonText } from "./json-text";

/** Record the item version that carried the question's answer back; 0 means none will. */
export function* setQuestionHandoffVersionSteps(q: Q, questionId: string, version: number) {
  const { question } = q.t;
  yield* q.exec(
    q.orm.update(question).set({ handoffVersion: version }).where(eq(question.id, questionId)),
  );
}

/** Store the answer to a retry question, which no agent turn will read. */
export function* setRetryAnswerSteps(q: Q, questionId: string, answer: string) {
  const { question } = q.t;
  yield* q.exec(
    q.orm.update(question).set({ answer, handoffVersion: 0 }).where(eq(question.id, questionId)),
  );
}

/** Answered questions on this session no turn has received yet, oldest answer first. */
export function* pendingAnswerHandoffsSteps(
  q: Q,
  itemId: string,
  sessionId: string,
  excludedKinds: readonly string[],
) {
  const { question } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: question.id,
        body: question.body,
        options: jsonText(question.options),
        answer: question.answer,
      })
      .from(question)
      .where(
        and(
          eq(question.itemId, itemId),
          eq(question.sessionId, sessionId),
          eq(question.status, "answered"),
          isNull(question.cancelledAt),
          isNull(question.handoffVersion),
          notInArray(question.kind, [...excludedKinds]),
        ),
      )
      .orderBy(asc(question.answeredAt), asc(question.id)),
  );
}

/** Whether `ask()` recorded this question and it still waits for an answer on the session. */
export function* askedQuestionOpenSteps(q: Q, sessionId: string, questionId: string) {
  const { question, workItemEvent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItemEvent)
      .innerJoin(question, eq(question.id, workItemEvent.payloadDigest))
      .where(
        and(
          eq(workItemEvent.kind, "ask"),
          openQuestionFilter(q, sessionId),
          eq(question.id, questionId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function openQuestionFilter(q: Q, sessionId?: string | SQLWrapper) {
  const { question } = q.t;
  return and(
    sessionId === undefined ? undefined : eq(question.sessionId, sessionId),
    eq(question.status, "open"),
    isNull(question.cancelledAt),
  );
}

export function sentOpenElicitation(q: Q, sessionId: string | SQLWrapper) {
  const { question, outbox } = q.t;
  return q.orm
    .select({ one: sql`1` })
    .from(question)
    .innerJoin(outbox, eq(jsonField(outbox.payload, "questionId"), question.id))
    .where(
      and(
        openQuestionFilter(q, sessionId),
        eq(outbox.orderingKey, question.sessionId),
        eq(outbox.target, "linear"),
        eq(outbox.op, "elicitation"),
        eq(outbox.status, "sent"),
      ),
    );
}

export function* sentOpenElicitationSteps(q: Q, sessionId: string) {
  return (yield* q.one(sentOpenElicitation(q, sessionId).limit(1))) !== undefined;
}

export function* itemHasOpenQuestionSteps(q: Q, itemId: string) {
  const { question } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: question.id })
      .from(question)
      .where(and(openQuestionFilter(q), eq(question.itemId, itemId)))
      .limit(1),
  );
  return row !== undefined;
}
