import { and, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { workspaceMemberUsable } from "./workspace";

export type TaskToolRequester = {
  workspaceId: string;
  ownerUserId: string | null;
  currentRunId: string | null;
  state: string;
  cancelRequested: boolean;
  ownerActive: boolean;
};

export function* taskToolRequesterSteps(q: Q, itemId: string): Steps<TaskToolRequester | null> {
  const { linearSession, workItem, workspace, workspaceMember } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: workspace.id,
        ownerUserId: workItem.ownerUserId,
        currentRunId: workItem.currentRunId,
        state: workItem.state,
        cancelRequested: workItem.cancelRequested,
        active: workspaceMember.active,
        revokedAt: workspaceMember.revokedAt,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .leftJoin(
        workspaceMember,
        and(
          eq(workspaceMember.workspaceId, workspace.id),
          eq(workspaceMember.userId, workItem.ownerUserId),
        ),
      )
      .where(eq(workItem.id, itemId))
      .limit(1),
  );
  if (!row) return null;
  return {
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    currentRunId: row.currentRunId,
    state: row.state,
    cancelRequested: row.cancelRequested !== 0,
    ownerActive:
      row.ownerUserId !== null &&
      workspaceMemberUsable(
        row.active === null ? null : { active: row.active, revokedAt: row.revokedAt },
      ),
  };
}
