import { closeAbandonedSlackQuestionsSteps, enqueueJobOnce, type Db } from "../db";
import { SLACK_THREAD_JOB } from "./threads";

export const SLACK_QUESTION_SWEEP_JOB = "slack.question.sweep";
export const SLACK_QUESTION_SWEEP_EVERY_MS = 5 * 60_000;
export const SLACK_QUESTION_ABANDONED_MS = 60 * 60_000;

export function enqueueSlackQuestionSweep(store: Db, now: number) {
  return enqueueJobOnce(store, {
    queue: SLACK_QUESTION_SWEEP_JOB,
    jobKey: SLACK_QUESTION_SWEEP_JOB,
    recurringEveryMs: SLACK_QUESTION_SWEEP_EVERY_MS,
    now,
  });
}

export function sweepAbandonedSlackQuestions(store: Db, now: number): Promise<string[]> {
  const input = { queue: SLACK_THREAD_JOB, cutoff: now - SLACK_QUESTION_ABANDONED_MS };
  return store.transaction((q) => closeAbandonedSlackQuestionsSteps(q, input, now));
}
