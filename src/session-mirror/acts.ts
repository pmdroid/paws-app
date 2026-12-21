import type { Db } from "../db";
import { applyQueuedAnswer, getQuestionSteps, type QuestionAnswer } from "../questions";
import { sendSessionMessageAs, type SendSessionMessage } from "../session-controls";
import type { SessionMirrorActs } from "./mirror";

/** The process isn't ready to act yet, so the act is retried. */
class NotReady extends Error {}

/**
 * The acts of the Paws session page, for a mirror: each runs the code the page's own request
 * runs on the worker that owns the run, so the person is checked and the act recorded the same way.
 * `send`, `submit` and `stop` return null until the process can act.
 */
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
    async message({ itemId, person, body, key, at }) {
      const outcome = await sendSessionMessageAs(
        input.db,
        { itemId, message: body, key, ...person, requestedAt: at },
        ready(input.send()),
      );
      if (outcome === "sent") return { outcome: "applied" };
      return {
        outcome: "refused",
        reason:
          outcome === "refused"
            ? "the person may not send messages to this work"
            : outcome === "not_running"
              ? "the work's agent isn't running"
              : "the work changed before the message was sent",
      };
    },
    async answer({ itemId, person, questionId, body }) {
      const submit = ready(input.submit());
      const question = await input.db.run((q) => getQuestionSteps(q, questionId));
      if (question === null || question.itemId !== itemId)
        return { outcome: "refused", reason: "the question isn't part of this session" };
      const outcome = await applyQueuedAnswer(
        input.db,
        { questionId, answer: body, ...person },
        submit,
        now,
      );
      if (outcome === "answered") return { outcome: "applied" };
      // Still open, with no live agent to take it yet: the same answer is tried again.
      if (outcome === "retry") throw new NotReady("The question is still open.");
      return {
        outcome: "refused",
        reason:
          outcome === "refused"
            ? "the person may not answer this question"
            : "the question is no longer waiting",
      };
    },
    async stop({ itemId, person }) {
      const outcome = await ready(input.stop())(itemId, person);
      if (outcome === "applied") return { outcome: "applied" };
      return {
        outcome: "refused",
        reason:
          outcome === "denied"
            ? "the person may not stop this work"
            : "the work can't be stopped now",
      };
    },
  };
}
