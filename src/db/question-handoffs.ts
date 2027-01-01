import type { QuestionKind } from "./schema-pg";
import { and, asc, eq, isNull, notInArray, notExists } from "drizzle-orm";
import { type Q } from "./db";
import { jsonText } from "./json-text";

export function* setQuestionHandoffVersionSteps(q: Q, questionId: string, version: number) {
  const { question } = q.t;
  yield* q.exec(
    q.orm.update(question).set({ handoffVersion: version }).where(eq(question.id, questionId)),
  );
}

export function* setRetryAnswerSteps(q: Q, questionId: string, answer: string) {
  const { question } = q.t;
  yield* q.exec(
    q.orm.update(question).set({ answer, handoffVersion: 0 }).where(eq(question.id, questionId)),
  );
}

export function* pendingAnswerHandoffsSteps(
  q: Q,
  itemId: string,
  sessionId: string,
  excludedKinds: readonly QuestionKind[],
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

export function openQuestionFilter(q: Q) {
  const { question } = q.t;
  return and(eq(question.status, "open"), isNull(question.cancelledAt));
}

export function* itemHasOpenQuestionSteps(q: Q, itemId: string, allowVisualReview = false) {
  const { question, visualReview } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: question.id })
      .from(question)
      .where(
        and(
          openQuestionFilter(q),
          eq(question.itemId, itemId),
          allowVisualReview
            ? notExists(
                q.orm
                  .select({ id: visualReview.questionId })
                  .from(visualReview)
                  .where(
                    and(
                      eq(visualReview.questionId, question.id),
                      eq(visualReview.itemId, itemId),
                      eq(visualReview.kind, "review"),
                    ),
                  ),
              )
            : undefined,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
