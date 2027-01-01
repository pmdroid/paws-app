import { emitJobReady, type Db, type Q, type Steps } from "../src/db";
import {
  answerQuestionSteps,
  answerSteps,
  askSteps,
  cancelItemQuestionsSteps,
  findOpenQuestionSteps,
  openLinkAskSteps,
  openQuestionSteps,
  type AnswerEffects,
  type AnswerOutcome,
  type Asked,
  type QuestionAsker,
  type QuestionReply,
  type StoredQuestion,
} from "../src/questions";

type AskArgs = Parameters<typeof askSteps> extends [unknown, unknown, ...infer Rest] ? Rest : never;

export function askPg(db: Db, asker: QuestionAsker, ...args: AskArgs): Promise<Asked> {
  return db.transaction((q) => askSteps(q, asker, ...args));
}

export function openQuestionPg(
  db: Db,
  input: Parameters<typeof openQuestionSteps>[1],
): Promise<StoredQuestion> {
  return db.run((q) => openQuestionSteps(q, input));
}

export function openLinkAskPg(db: Db, input: Parameters<typeof openLinkAskSteps>[1]) {
  return db.transaction((q) => openLinkAskSteps(q, input));
}

export type OpenReply = Omit<QuestionReply, "questionId">;

/* Why: The person answers the question that is open now. */
export function* answerOpenSteps(
  q: Q,
  reply: OpenReply,
  effects: AnswerEffects = {},
): Steps<AnswerOutcome> {
  const open = yield* findOpenQuestionSteps(q, reply.sessionId);
  return yield* answerSteps(q, { ...reply, questionId: open?.id ?? "none" }, effects);
}

export async function answerPg(
  db: Db,
  reply: OpenReply,
  effects: AnswerEffects = {},
): Promise<AnswerOutcome> {
  const outcome = await db.transaction((q) => answerOpenSteps(q, reply, effects));
  emitJobReady(db);
  return outcome;
}

export function answerQuestionPg(
  db: Db,
  id: string,
  input: Parameters<typeof answerQuestionSteps>[2],
): Promise<StoredQuestion | null> {
  return db.transaction((q) => answerQuestionSteps(q, id, input));
}

type CancelArgs =
  Parameters<typeof cancelItemQuestionsSteps> extends [unknown, ...infer Rest] ? Rest : never;

export function cancelItemQuestionsPg(db: Db, ...args: CancelArgs) {
  return db.transaction((q) => cancelItemQuestionsSteps(q, ...args));
}
