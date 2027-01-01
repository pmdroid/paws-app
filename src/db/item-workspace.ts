import { and, asc, eq, inArray } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import type { Q, Steps } from "./db";
import { ITEM_DEPENDENCY } from "./task-blocks";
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

/* Invariant: Follow-ups of follow-ups lead back to work with a session, whose client says who may see them. How many queries this
 * takes depends on how deep they go, and not on how many items there are. `open` has no origin and no tracker team. */
function* followUpSourcesSteps(q: Q, itemIds: readonly string[]) {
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
  const sessions = new Map(itemIds.map((id) => [id, sessionOf(id)]));
  const keys = [...new Set([...sessions.values()].flatMap((key) => key ?? []))];
  const rows = keys.length
    ? yield* q.all(
        q.orm
          .select({ key: s.sessionId, client: s.oauthClientId })
          .from(s)
          .where(inArray(s.sessionId, keys)),
      )
    : [];
  const clients = new Map(rows.map(({ key, client }) => [key, client]));
  return {
    open: (id: string) => !origins.get(id)!.length && items.get(id)?.provider !== LINEAR_PROVIDER,
    clientOf: (id: string) => clients.get(sessions.get(id) ?? "") ?? null,
  };
}

// Security: A worker must recheck the source team when it consumes a queued action on a native child.
export function* followUpClientIdSteps(q: Q, itemId: string): Steps<string | null> {
  return (yield* followUpSourcesSteps(q, [itemId])).clientOf(itemId);
}

type Viewer = { workspaceId: string; userId?: string; sessionIds?: readonly string[] | null };

/* Security: The one rule for who reaches work without a session of its own, for one item and for many. */
export function* followUpsAccessibleSteps(
  q: Q,
  itemIds: readonly string[],
  { workspaceId, userId, sessionIds }: Viewer,
): Steps<Set<string>> {
  const { open, clientOf } = yield* followUpSourcesSteps(q, itemIds);
  const keyIn = (keys: readonly string[]) => {
    const visible = new Set(keys);
    return (id: string) => visible.has(nativeItemVisibilityKey(id));
  };
  const accessible = new Set(itemIds.filter(open));
  const closed = itemIds.filter((id) => !accessible.has(id));
  const asked = sessionIds ? closed.filter(keyIn(sessionIds)) : closed;
  if (!userId) return new Set([...accessible, ...(sessionIds ? asked : [])]);
  for (const [client, ids] of Map.groupBy(asked, (id) => clientOf(id) ?? "")) {
    const visible = yield* workspaceSessionIdsSteps(q, workspaceId, userId, client);
    for (const id of ids.filter(keyIn(visible))) accessible.add(id);
  }
  return accessible;
}

export function* followUpAccessibleSteps(q: Q, itemId: string, viewer: Viewer): Steps<boolean> {
  return (yield* followUpsAccessibleSteps(q, [itemId], viewer)).has(itemId);
}
