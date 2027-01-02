import { shownBlockersSteps } from "./stopped-blockers";
import { WAIT_QUESTION, WAIT_REASONS } from "../core";
import {
  applyWorkCommandSteps,
  clearWaitSteps,
  releaseDependencySteps,
  wakeMergesBehindSteps,
  getWorkItemSteps,
  questionWaitsSteps,
  sameWaitScopeSteps,
  setQuestionHandoffVersionSteps,
  updateWaitSteps,
  type Q,
} from "../db";
import type { StoredQuestion } from "../questions";

export function* answerWaitSteps(q: Q, question: StoredQuestion, now: number) {
  if (!question.reason.startsWith(WAIT_QUESTION)) return false;
  const answer = question.answer?.trim().toLowerCase();
  const waits = yield* questionWaitsSteps(q, question.id);
  const anchor = waits.find((w) => w.itemId === question.itemId);
  for (const wait of waits) {
    const item = yield* getWorkItemSteps(q, wait.itemId, true);
    // Why: Work that went on in the meantime has no such wait any more.
    const still = (yield* questionWaitsSteps(q, question.id)).some(
      (one) => one.itemId === wait.itemId && one.reason === wait.reason,
    );
    if (!item || !still || item.cancelRequested) continue;
    if (!anchor || (wait !== anchor && !(yield* sameWaitScopeSteps(q, anchor, wait)))) {
      yield* updateWaitSteps(q, wait, { questionId: null });
      continue;
    }
    const [keep, stop] = WAIT_REASONS[wait.reason].answers;
    if (wait.reason === "stopped_dependency" && answer === "merge without it") {
      const ids = wait.detail.blockers;
      const shown = new Set<string>(
        Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
      );
      for (const { node } of yield* shownBlockersSteps(q, item.id, shown))
        yield* releaseDependencySteps(q, item.id, node, now);
      yield* wakeMergesBehindSteps(q, now);
      yield* clearWaitSteps(q, item.id, wait.reason, now);
    } else if (answer === stop.toLowerCase()) {
      yield* applyWorkCommandSteps(
        q,
        {
          type: "cancel",
          itemId: item.id,
          source: item.issue?.provider ?? "dashboard",
          requestedAt: now,
        },
        now,
      );
    } else {
      const deadlineAt =
        answer === keep.toLowerCase()
          ? now +
            (WAIT_REASONS[wait.reason].deadlineAfter === 0
              ? 24 * 3600000
              : Number(wait.detail.durationMs))
          : wait.deadlineAt;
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
