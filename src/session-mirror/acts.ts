import { type Db, getWorkItemSteps, getSessionMessageByKey } from "../db";
import {
  applyQueuedAnswer,
  findOpenQuestionSteps,
  getQuestionSteps,
  isPawsAnswerKind,
  type QuestionAnswer,
} from "../questions";
import {
  MESSAGE_FINISHED,
  MESSAGE_STOPPED,
  sendSessionMessageAs,
  type SendSessionMessage,
} from "../session-controls";
import type { SessionMirrorActs } from "./mirror";

/* Why: The process isn't ready to act yet, so the act is retried. */
class NotReady extends Error {}

/* Why: The acts of the Paws session page, for a mirror: each runs the code the page's own request runs on the worker that owns the run, so the person is checked and the act recorded the same way. `send`, `submit` and `stop` return null until the process can act. */
export function sessionPageActs(input: {
  db: Db;
  send: () => SendSessionMessage | null;
  submit: () => QuestionAnswer | null;
  stop: () =>
    | ((
        itemId: string,
        person: { workspaceId: string; userId: string },
      ) => Promise<"applied" | "denied" | "stale">)
    | null;
  now?: () => number;
}): SessionMirrorActs {
  const now = input.now ?? Date.now;
  function ready<T>(value: T | null): T {
    if (value === null) throw new NotReady("Paws isn't ready to act on sessions yet.");
    return value;
  }
  return {
    async message({ itemId, person, body, key, origin, at }) {
      const outcome = await sendSessionMessageAs(
        input.db,
        { itemId, message: body, key, origin, ...person, requestedAt: at },
        ready(input.send()),
        now,
      );
      if (outcome === "sent") return { outcome: "applied" };
      if (outcome === "queued") {
        const question = await input.db.run(function* (q) {
          const item = yield* getWorkItemSteps(q, itemId);
          return item ? yield* findOpenQuestionSteps(q, item.sessionId) : null;
        });
        const decision = question?.itemId === itemId && !isPawsAnswerKind(question.kind);
        return { outcome: "applied", reason: decision ? "queued_decision" : "queued" };
      }
      const reason = (await getSessionMessageByKey(input.db, key))?.reason;
      if (reason === MESSAGE_FINISHED) return { outcome: "refused", reason: "finished" };
      if (reason === MESSAGE_STOPPED) return { outcome: "refused", reason: "stopped" };
      return {
        outcome: "refused",
        reason: outcome === "refused" ? "message_denied" : "message_stale",
      };
    },
    async answer({ itemId, person, questionId, body }) {
      const question = await input.db.run((q) => getQuestionSteps(q, questionId));
      if (question === null || question.itemId !== itemId)
        return { outcome: "refused", reason: "question_missing" };
      if (question.status === "answered") return { outcome: "refused", reason: "answered" };
      if (question.status !== "open") return { outcome: "refused", reason: "closed" };
      if (!isPawsAnswerKind(question.kind)) return { outcome: "refused", reason: "decision" };
      const outcome = await applyQueuedAnswer(
        input.db,
        { questionId, answer: body, ...person },
        ready(input.submit()),
        now,
      );
      if (outcome === "answered") return { outcome: "applied" };
      if (outcome === "retry") throw new NotReady("The question is still open.");
      return { outcome: "refused", reason: outcome === "refused" ? "answer_denied" : "closed" };
    },
    async stop({ itemId, person }) {
      const outcome = await ready(input.stop())(itemId, person);
      if (outcome === "applied") return { outcome: "applied" };
      return { outcome: "refused", reason: outcome === "denied" ? "stop_denied" : "stop_stale" };
    },
  };
}
