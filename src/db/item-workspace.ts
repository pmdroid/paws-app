import { and, asc, eq, inArray } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import type { Q, Steps } from "./db";
import { filedIssueOriginsSteps } from "./item-filed-issues";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { getWorkItemSteps } from "./items";
import { linearSessionClientIdSteps } from "./linear-sessions";
import { workspaceSessionIdsSteps } from "./workspace-scope";
import { nativeItemVisibilityKey } from "./visible-items";
import { workspaceMemberUsableWhere } from "./workspace";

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

/* Why: Whether a member signed in to `workspaceId` reaches this item by its id: through a Linear session they can see, or, for work with no Linear session, because it is their workspace's. */
export function* workspaceReachesItemSteps(
  q: Q,
  item: { id: string; linearIssueId: string | null; sessionKey: string | null },
  viewer: { workspaceId: string; sessionIds: readonly string[] },
): Steps<boolean> {
  if (item.sessionKey !== null) return viewer.sessionIds.includes(item.sessionKey);
  if (item.linearIssueId !== null) return false;
  return (
    (yield* pawsWorkInWorkspaceSteps(q, item.id, viewer.workspaceId)) &&
    (yield* followUpAccessibleSteps(q, item.id, viewer))
  );
}

// Security: A worker must recheck the source team when it consumes a queued action on a native child.
export function* followUpClientIdSteps(q: Q, itemId: string): Steps<string | null> {
  const seen = new Set<string>();
  const pending = [itemId];
  for (const id of pending) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const link of yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, id)) {
      const parent = yield* getWorkItemSteps(q, link.itemId);
      if (parent?.sessionKey) return yield* linearSessionClientIdSteps(q, parent.sessionKey);
      pending.push(link.itemId);
    }
  }
  return null;
}

export function* followUpAccessibleSteps(
  q: Q,
  itemId: string,
  viewer: { workspaceId: string; userId?: string; sessionIds?: readonly string[] | null },
): Steps<boolean> {
  if (!(yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId)).length) {
    if ((yield* getWorkItemSteps(q, itemId))?.issue?.provider !== LINEAR_PROVIDER) return true;
  }
  const key = nativeItemVisibilityKey(itemId);
  if (viewer.sessionIds && !viewer.sessionIds.includes(key)) return false;
  if (!viewer.userId) return viewer.sessionIds != null;
  const clientId = yield* followUpClientIdSteps(q, itemId);
  const visible = yield* workspaceSessionIdsSteps(
    q,
    viewer.workspaceId,
    viewer.userId,
    clientId ?? "",
  );
  return visible.includes(key);
}

/* Security: `followUpAccessibleSteps` for one person and many items. How many queries it takes depends on how deep follow-ups of
 * follow-ups go, and not on how many items there are. */
export function* followUpsAccessibleSteps(
  q: Q,
  itemIds: readonly string[],
  { workspaceId, userId }: { workspaceId: string; userId: string },
): Steps<Set<string>> {
  const { workItem: i, itemFiledIssue: f, linearSession: s } = q.t;
  const items = new Map<string, { provider: string | null; sessionKey: string | null }>();
  const origins = new Map<string, string[]>();
  for (let level = [...new Set(itemIds)]; level.length;) {
    const rows = yield* q.all(
      q.orm
        .select({ id: i.id, provider: i.issueProvider, sessionKey: i.sessionKey })
        .from(i)
        .where(inArray(i.id, level)),
    );
    for (const { id, ...row } of rows) items.set(id, row);
    const links = yield* q.all(
      q.orm
        .select({ child: f.sourceRef, origin: f.itemId })
        .from(f)
        .where(and(eq(f.sourceKind, ITEM_DEPENDENCY), inArray(f.sourceRef, level)))
        .orderBy(asc(f.filedAt), asc(f.itemId)),
    );
    for (const id of level) origins.set(id, []);
    for (const { child, origin } of links) origins.get(child)!.push(origin);
    level = [...new Set(links.map(({ origin }) => origin))].filter((id) => !origins.has(id));
  }
  const sessionOf = (itemId: string) => {
    const pending = new Set([itemId]);
    for (const id of pending)
      for (const origin of origins.get(id)!) {
        const key = items.get(origin)?.sessionKey;
        if (key) return key;
        pending.add(origin);
      }
    return null;
  };
  const open = (id: string) =>
    !origins.get(id)!.length && items.get(id)?.provider !== LINEAR_PROVIDER;
  const accessible = new Set(itemIds.filter(open));
  const asked = itemIds
    .filter((id) => !accessible.has(id))
    .map((id) => ({ id, session: sessionOf(id) }));
  const sessions = asked.flatMap(({ session }) => session ?? []);
  const clients = new Map(
    (sessions.length
      ? yield* q.all(
          q.orm
            .select({ id: s.sessionId, client: s.oauthClientId })
            .from(s)
            .where(inArray(s.sessionId, sessions)),
        )
      : []
    ).map(({ id, client }) => [id, client]),
  );
  const byClient = Map.groupBy(asked, ({ session }) => clients.get(session ?? "") ?? "");
  for (const [client, rows] of byClient) {
    const visible = new Set(yield* workspaceSessionIdsSteps(q, workspaceId, userId, client));
    for (const { id } of rows) if (visible.has(nativeItemVisibilityKey(id))) accessible.add(id);
  }
  return accessible;
}
