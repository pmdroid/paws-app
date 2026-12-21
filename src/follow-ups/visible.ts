import { workStartSteps, type Q, type Steps, type WorkItemRecord } from "../db";

export type WorkViewer = {
  principal: { workspaceId: string };
  /** Sessions the signed-in person can see. */
  sessionIds: readonly string[];
};

/**
 * Whether the signed-in person can see work item `item`: work with a session when they can see
 * the session, and work started in Paws, which has none, when it belongs to their workspace.
 * Every member sees work on every connected repository.
 */
export function* workVisibleSteps(q: Q, item: WorkItemRecord, viewer: WorkViewer): Steps<boolean> {
  if (item.sessionKey !== null) return viewer.sessionIds.includes(item.sessionKey);
  const start = yield* workStartSteps(q, item.id);
  return start !== null && start.workspaceId === viewer.principal.workspaceId;
}
