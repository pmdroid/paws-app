import { and, desc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export function* memberLinearSessionDetailSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<string | null> {
  const { workspaceMember } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ detail: workspaceMember.linearSessionDetail })
      .from(workspaceMember)
      .where(and(eq(workspaceMember.workspaceId, workspaceId), eq(workspaceMember.userId, userId))),
  );
  return row?.detail ?? null;
}

export function* setMemberLinearSessionDetailSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  detail: string | null,
): Steps<boolean> {
  const { workspaceMember } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workspaceMember)
      .set({ linearSessionDetail: detail })
      .where(and(eq(workspaceMember.workspaceId, workspaceId), eq(workspaceMember.userId, userId)))
      .returning({ userId: workspaceMember.userId }),
  );
  return rows.length > 0;
}

export function* sessionDelegatorDetailSteps(q: Q, sessionId: string): Steps<string | null> {
  const { linearSession, workItem, workspace, workspaceMember, workspaceUser } = q.t;
  const item = yield* q.one(
    q.orm
      .select({
        workspaceId: workspace.id,
        delegatedBy: workItem.delegatedBy,
        ownerUserId: workItem.ownerUserId,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(eq(workItem.sessionKey, sessionId))
      .orderBy(desc(workItem.createdAt), desc(workItem.id))
      .limit(1),
  );
  if (!item) return null;
  if (item.delegatedBy) {
    const delegator = yield* q.one(
      q.orm
        .select({ detail: workspaceMember.linearSessionDetail })
        .from(workspaceMember)
        .innerJoin(workspaceUser, eq(workspaceUser.id, workspaceMember.userId))
        .where(
          and(
            eq(workspaceMember.workspaceId, item.workspaceId),
            eq(workspaceUser.linearUserId, item.delegatedBy),
          ),
        ),
    );
    if (delegator) return delegator.detail;
  }
  if (!item.ownerUserId) return null;
  return yield* memberLinearSessionDetailSteps(q, item.workspaceId, item.ownerUserId);
}
