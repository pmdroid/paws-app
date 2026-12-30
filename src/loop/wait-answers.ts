import { WAIT_QUESTION, WAIT_REASONS } from "../core";
import {
  applyWorkCommandSteps,
  getWorkItemSteps,
  questionWaitsSteps,
  sameWaitScopeSteps,
  setQuestionHandoffVersionSteps,
  updateWaitSteps,
  type Q,
} from "../db";
import type { StoredQuestion } from "../questions";

export function* answerWaitSteps(
  q: Q,
  question: StoredQuestion,
  now: number,
  self: string | undefined,
) {
  if (!question.reason.startsWith(WAIT_QUESTION)) return false;
  const answer = question.answer?.trim().toLowerCase();
  const waits = yield* questionWaitsSteps(q, question.id);
  const anchor = waits.find((w) => w.itemId === question.itemId);
  for (const wait of waits) {
    const item = yield* getWorkItemSteps(q, wait.itemId, true);
    if (!item || item.state !== wait.itemState || item.cancelRequested) continue;
    if (!anchor || (wait !== anchor && !(yield* sameWaitScopeSteps(q, anchor, wait)))) {
      yield* updateWaitSteps(q, wait, { questionId: null });
      continue;
    }
    const [keep, stop] = WAIT_REASONS[wait.reason].answers;
    if (answer === stop.toLowerCase()) {
      yield* applyWorkCommandSteps(
        q,
        {
          type: "cancel",
          itemId: item.id,
          source: item.issue?.provider ?? "dashboard",
          requestedAt: now,
        },
        now,
        undefined,
        {},
        self,
      );
    } else {
      const deadlineAt =
        answer === keep.toLowerCase() ? now + Number(wait.detail.durationMs) : wait.deadlineAt;
      yield* updateWaitSteps(q, wait, {
        questionId: null,
        deadlineAt,
        ...(answer === keep.toLowerCase()
          ? { detail: { ...wait.detail, renewedUntil: deadlineAt } }
          : {}),
      });
    }
  }
  yield* setQuestionHandoffVersionSteps(q, question.id, 0);
  return true;
}
