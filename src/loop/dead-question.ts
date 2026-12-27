import {
  dropDeadElicitationsSteps,
  getWorkItemSteps,
  journal,
  questionHasLinkedRecordsSteps,
  recordQuestionReaskSteps,
  redeliverQuestionSteps,
  type Db,
} from "../db";
import { cancelQuestionSteps, getQuestionSteps } from "../questions";
import { askSteps } from "./operations";

export async function reaskDeadQuestion(
  store: Db,
  input: { itemId: string; questionId: string; jobId: number; now: number },
): Promise<string | null> {
  return await store.transaction(function* (q) {
    const { itemId, questionId, jobId, now } = input;
    const item = yield* getWorkItemSteps(q, itemId);
    const question = yield* getQuestionSteps(q, questionId);
    return null;
  });
}
