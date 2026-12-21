import {
  auditWorkspaceAccessSteps,
  recordSessionActivitySteps,
  type Db,
  type Q,
  type Steps,
} from "../db";

/** The source key of a person's action on the session timeline. */
export const SESSION_ACTION_KEY = "paws-action:";

export type SessionAction = {
  item: { id: string; sessionId: string; key: string };
  workspaceId: string;
  userId: string;
  /** The person's Paws name, as the timeline shows it. */
  name: string;
  /** The Audit history action, such as `session.message`. */
  action: string;
  /** The timeline line, which names the person. */
  body: string;
  /** Unique for this action, so a replay records it once. */
  key: string;
  now: number;
};

/**
 * Records a person's action on the Paws session timeline with who did it, and its Audit history
 * row, in one transaction.
 */
export function* recordSessionActionSteps(q: Q, input: SessionAction): Steps<void> {
  yield* recordSessionActivitySteps(q, {
    sessionId: input.item.sessionId,
    itemId: input.item.id,
    kind: "action",
    body: input.body,
    sourceKey: `${SESSION_ACTION_KEY}${input.key}`,
    now: input.now,
  });
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    action: input.action,
    subject: `${input.item.key} ${input.key}`,
    now: input.now,
  });
}

export async function recordSessionAction(store: Db, input: SessionAction): Promise<void> {
  await store.transaction((q) => recordSessionActionSteps(q, input));
}
