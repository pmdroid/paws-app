import { and, asc, eq, isNull, notInArray, sql } from "drizzle-orm";
import { type Q } from "./db";
import { jsonText } from "./json-text";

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
          eq(question.sessionId, sessionId),
          eq(question.id, questionId),
          isNull(question.cancelledAt),
          eq(question.status, "open"),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
