import { canAct, type ActionActor } from "../workspace";

export type Answerer = ActionActor;

export type AnswerableQuestion =
  | { kind: "agent" }
  | { kind: "clarification" }
  | { kind: "repository" }
  | { kind: "runner-wait" }
  | { kind: "runner-repository" }
  | { kind: "time-limit" }
  | { kind: "closeout-help" }
  | { kind: "ci-help" }
  | { kind: "visual-review" }
  | { kind: "github-auth"; actorId: string }
  | { kind: "plan-approval" }
  | { kind: "split" }
  | { kind: "link"; allowedIds: readonly string[] }
  | { kind: "push-outage" }
  | { kind: "policy-outage" };

export const answerer = (id: string): Answerer | null =>
  canAct({ id }, { kind: "answer" }).allowed ? { id } : null;

export const canAnswer = (question: AnswerableQuestion, user: Answerer): boolean =>
  canAct(user, {
    kind: "answer",
    ...(question.kind === "github-auth"
      ? { allowedIds: [question.actorId] }
      : question.kind === "link"
        ? { allowedIds: [...question.allowedIds] }
        : {}),
  }).allowed;
