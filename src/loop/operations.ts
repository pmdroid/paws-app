import { assertQuestionOwner } from "../core";
import {
  type Db,
  applyWorkItemEventSteps,
  getWorkItemSteps,
  saveCheckpointSteps,
  type Q,
  type Steps,
  type RestartHandoff,
  type WorkItemRecord,
  restart as restartItem,
} from "../db";
import {
  askSteps as openQuestionSteps,
  type Asked,
  type QuestionAsker,
  type StoredQuestion,
} from "../questions";

export { halt, restartSteps, type RestartHandoff } from "../db";

type Asker = QuestionAsker & { pending?: boolean; workspace?: boolean };
type AskArgs =
  Parameters<typeof openQuestionSteps> extends [unknown, unknown, ...infer Rest] ? Rest : never;

export function* askSteps(q: Q, asker: Asker, ...args: AskArgs): Steps<Asked> {
  const { pending, workspace, ...owner } = asker;
  const item = yield* getWorkItemSteps(q, owner.itemId);
  assertQuestionOwner(owner, item, pending);
  const result = yield* openQuestionSteps(q, owner, ...args);
  if (!pending && !workspace && item.state !== "queued")
    yield* awaitQuestionSteps(q, item, result.question, args[2]?.now ?? Date.now());
  return result;
}

export async function restart(
  store: Db,
  item: WorkItemRecord,
  handoff: RestartHandoff,
): Promise<number | null> {
  return await restartItem(store, item, handoff);
}

export function* awaitQuestionSteps(
  q: Q,
  item: WorkItemRecord,
  question: StoredQuestion,
  now: number,
): Steps<void> {
  yield* applyWorkItemEventSteps(q, item.id, "blocking_question", {
    kind: "ask",
    reason: question.reason,
    payloadDigest: question.id,
    now,
  });
  if (item.checkpoint)
    yield* saveCheckpointSteps(q, item.id, { ...item.checkpoint, phase: "awaiting_input" });
}
