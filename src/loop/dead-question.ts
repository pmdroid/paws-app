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
    if (
      item === null ||
      question === null ||
      item.state !== "awaiting_input" ||
      item.cancelRequested ||
      item.sessionKey === null ||
      question.itemId !== item.id ||
      question.sessionId !== item.sessionKey ||
      question.status !== "open" ||
      question.cancelledAt !== null
    )
      return null;
    if (yield* questionHasLinkedRecordsSteps(q, question.id)) {
      if ((yield* redeliverQuestionSteps(q, question.id, now)) === null) return null;
      yield* recordQuestionReaskSteps(q, jobId, question.id);
      return question.id;
    }
    yield* cancelQuestionSteps(q, question.id, now);
    const asked = yield* askSteps(
      q,
      {
        itemId: item.id,
        runId: item.currentRunId,
        sessionId: item.sessionKey,
        version: item.version,
      },
      question.kind,
      question.body,
      {
        options: question.options,
        ...(question.context === null ? {} : { context: question.context }),
        reason: question.reason,
        now,
      },
    );
    yield* dropDeadElicitationsSteps(q, question.id, `Re-asked as question ${asked.question.id}.`);
    yield* recordQuestionReaskSteps(q, jobId, asked.question.id);
    journal(`item ${item.id} question ${question.id} re-asked as ${asked.question.id}`);
    return asked.question.id;
  });
}
