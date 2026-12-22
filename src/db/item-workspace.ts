import { and, asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { workspaceMemberUsableWhere } from "./workspace";

/**
 * The workspace of work with no issue: the one its start record names, for work saved through the
 * start command. Older work with no start record falls back to the one workspace its owner may
 * use, or null when there is none or more than one.
 */
export function* ownerWorkspaceSteps(q: Q, itemId: string): Steps<string | null> {
  const { workItem, workspaceMember, workStart } = q.t;
  const started = yield* q.one(
    q.orm
      .select({ workspaceId: workStart.workspaceId })
      .from(workStart)
      .where(eq(workStart.itemId, itemId)),
  );
  if (started) return started.workspaceId;
  const rows = yield* q.all(
    q.orm
      .select({ workspaceId: workspaceMember.workspaceId })
      .from(workItem)
      .innerJoin(workspaceMember, eq(workspaceMember.userId, workItem.ownerUserId))
      .where(and(eq(workItem.id, itemId), workspaceMemberUsableWhere(workspaceMember)))
      .orderBy(asc(workspaceMember.workspaceId))
      .limit(2),
  );
  return rows.length === 1 ? rows[0]!.workspaceId : null;
}

/**
 * Whether work with no Linear issue and no Linear session belongs to `workspaceId`. Work whose
 * workspace nothing records belongs to the only workspace there is, and to none when there are more.
 */
export function* pawsWorkInWorkspaceSteps(
  q: Q,
  itemId: string,
  workspaceId: string,
): Steps<boolean> {
  const owner = yield* ownerWorkspaceSteps(q, itemId);
  if (owner !== null) return owner === workspaceId;
  const { workspace } = q.t;
  const all = yield* q.all(q.orm.select({ id: workspace.id }).from(workspace).limit(2));
  return all.length === 1 && all[0]!.id === workspaceId;
}

/**
 * Whether a member signed in to `workspaceId` reaches this item by its id: through a Linear
 * session they can see, or, for work with no Linear session, because it is their workspace's.
 */
export function* workspaceReachesItemSteps(
  q: Q,
  item: { id: string; linearIssueId: string | null; sessionKey: string | null },
  viewer: { workspaceId: string; sessionIds: readonly string[] },
): Steps<boolean> {
  if (item.sessionKey !== null) return viewer.sessionIds.includes(item.sessionKey);
  if (item.linearIssueId !== null) return false;
  return yield* pawsWorkInWorkspaceSteps(q, item.id, viewer.workspaceId);
}
