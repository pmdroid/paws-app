import { JOB_KIND } from "../core";
import {
  applyWorkItemEventSteps,
  enqueueJobOnceSteps,
  getWorkItemSteps,
  oldVisualReviewsWaitingSteps,
  saveCheckpointSteps,
  type Db,
} from "../db";
import { findOpenQuestionSteps, getQuestionSteps } from "../questions";
import { cancelVisualReviewQuestionSteps, postNoteSteps } from "./visual-review";

/* Why: A request that an older Paws opened can't be answered any more. Its check runs again and asks in today's way. */
export async function closeOldVisualReviews(store: Db, now: number): Promise<void> {
  for (const questionId of await store.run((q) => oldVisualReviewsWaitingSteps(q)))
    await store.transaction(function* (q) {
      const question = yield* getQuestionSteps(q, questionId);
      if (question?.status !== "open" && question?.status !== "queued") return;
      yield* cancelVisualReviewQuestionSteps(q, questionId, "cancelled", now);
      const item = yield* getWorkItemSteps(q, question.itemId);
      if (!item) return;
      const key = `visual-review-updated:${questionId}`;
      yield* postNoteSteps(
        q,
        question.sessionId,
        item,
        "Paws was updated, so this check runs again.",
        key,
        now,
      );
      // Why: Work in any other state checks again by itself, and paused work does when someone resumes it.
      if (
        item.state !== "awaiting_input" ||
        item.cancelRequested ||
        (yield* findOpenQuestionSteps(q, question.sessionId)) !== null
      )
        return;
      yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
      if (item.checkpoint)
        yield* saveCheckpointSteps(q, item.id, { ...item.checkpoint, phase: "verifying" });
      yield* enqueueJobOnceSteps(q, {
        queue: JOB_KIND.reverify,
        jobKey: key,
        payload: { itemId: item.id, decide: true },
        now,
      });
    });
}
