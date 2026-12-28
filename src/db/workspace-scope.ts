import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { repositoryIdSql } from "./repository-id";
import { alias } from "drizzle-orm/pg-core";
import { LINEAR_PROVIDER } from "../core";
import { ITEM_DEPENDENCY } from "./task-blocks";
import type { Q, Steps, Db } from "./db";
import { workspaceMemberUsableWhere } from "./workspace";
import { teamRepositoryAllowedSql } from "./repository-catalog";
import { linearSessionAllowedSql } from "./linear-access";
import { nativeItemVisibilityKey } from "./visible-items";

export function sessionRepositoryAllowed(repository: SQL): SQL {
  const parts = teamRepositoryAllowedSql("workspace.id", "linear_session.team_id", "\0").split(
    "\0",
  );
  return sql.join(
    parts.map((part) => sql.raw(part)),
    repository,
  );
}

function sessionCandidatesQuery(
  q: Q,
  workspaceId: string,
  userId: string,
  clientId: string,
  checkAccess: boolean,
) {
  const { linearSession: s, workspace: w, workspaceUserTeam: t, workItem: i } = q.t;
  const { workItemRepository: r, workspaceMember: m } = q.t;
  const onTeam = exists(
    q.orm
      .select({ one: sql`1` })
      .from(t)
      .where(and(eq(t.workspaceId, w.id), eq(t.userId, userId), eq(t.teamId, s.teamId))),
  );
  const outsideScope = exists(
    q.orm
      .select({ one: sql`1` })
      .from(i)
      .innerJoin(r, eq(r.itemId, i.id))
      .where(
        and(
          eq(i.sessionKey, s.sessionId),
          not(sessionRepositoryAllowed(sql`lower(${repositoryIdSql(r)})`)),
        ),
      ),
  );
  return q.orm
    .select({
      id: sql<string>`${s.sessionId}`.as("id"),
      native: sql<number>`0`.as("native"),
      origin: sql<string | null>`null::text`.as("origin"),
    })
    .from(s)
    .innerJoin(w, eq(w.linearOrganizationId, s.organizationId))
    .innerJoin(m, and(eq(m.workspaceId, w.id), eq(m.userId, userId)))
    .where(
      and(
        eq(w.id, workspaceId),
        workspaceMemberUsableWhere(m),
        eq(s.oauthClientId, clientId),
        isNotNull(s.installationObservedAt),
        isNotNull(s.teamId),
        or(eq(m.role, "admin"), onTeam),
        not(outsideScope),
        checkAccess ? linearSessionAllowedSql(q) : undefined,
      ),
    );
}

function nativeItemsQuery(q: Q, workspaceId: string, userId: string) {
  const { workStart: ws, workItem: i, workspaceMember: m, itemFiledIssue: f } = q.t;
  const { workspaceUserTeam: t, workspace: w } = q.t;
  const parent = alias(i, "origin_item");
  return q.orm
    .select({
      id: sql<string>`${ws.itemId}`.as("id"),
      native: sql<number>`1`.as("native"),
      origin: sql<string | null>`coalesce(${parent.sessionKey}, 'item:' || ${f.itemId})`.as(
        "origin",
      ),
    })
    .from(ws)
    .innerJoin(i, eq(i.id, ws.itemId))
    .innerJoin(w, eq(w.id, ws.workspaceId))
    .leftJoin(f, and(eq(f.sourceKind, ITEM_DEPENDENCY), eq(f.sourceRef, ws.itemId)))
    .leftJoin(parent, eq(parent.id, f.itemId))
    .leftJoin(
      t,
      and(eq(t.workspaceId, ws.workspaceId), eq(t.userId, userId), eq(t.teamId, i.teamId)),
    )
    .innerJoin(m, and(eq(m.workspaceId, ws.workspaceId), eq(m.userId, userId)))
    .where(
      and(
        eq(ws.workspaceId, workspaceId),
        isNull(i.sessionKey),
        isNull(i.linearIssueId),
        // Security: Keep team restrictions on historical work and its descendants. In GitHub and local workspaces the tracker team is metadata.
        or(
          isNull(w.linearOrganizationId),
          isNull(i.issueProvider),
          not(eq(i.issueProvider, LINEAR_PROVIDER)),
          isNotNull(t.teamId),
        ),
        workspaceMemberUsableWhere(m),
      ),
    );
}

export function* workspaceSessionCandidatesSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  clientId: string,
  checkAccess = false,
): Steps<string[]> {
  const rows = yield* q.all(
    sessionCandidatesQuery(q, workspaceId, userId, clientId, checkAccess).orderBy(
      asc(q.t.linearSession.sessionId),
    ),
  );
  return rows.map((row) => row.id);
}

export function* workspaceSessionIdsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  clientId: string,
): Steps<string[]> {
  const rows = yield* q.all(
    sessionCandidatesQuery(q, workspaceId, userId, clientId, true)
      .unionAll(nativeItemsQuery(q, workspaceId, userId))
      .orderBy(sql`native`, sql`id`),
  );
  // Security: A native follow-up inherits every origin's current access, even after starting or moving groups.
  const keys = new Set<string>();
  const waiting = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const row of rows) {
    const key = Number(row.native) === 1 ? nativeItemVisibilityKey(row.id) : row.id;
    keys.add(key);
    if (row.origin === null) continue;
    waiting.set(key, (waiting.get(key) ?? 0) + 1);
    const linked = children.get(row.origin) ?? [];
    linked.push(key);
    children.set(row.origin, linked);
  }
  const visible = [...keys].filter((key) => !waiting.has(key));
  for (const key of visible) {
    for (const child of children.get(key) ?? []) {
      const remaining = waiting.get(child)! - 1;
      if (remaining === 0) {
        waiting.delete(child);
        visible.push(child);
      } else waiting.set(child, remaining);
    }
  }
  return [...keys].filter((key) => !waiting.has(key));
}

export function workspaceSessionIds(
  store: Db,
  workspaceId: string,
  userId: string,
  clientId: string,
): Promise<string[]> {
  return store.run((q) => workspaceSessionIdsSteps(q, workspaceId, userId, clientId));
}

export function* sessionRepositoriesAllowedSteps(
  q: Q,
  sessionIds: readonly string[],
  repositories: readonly string[],
) {
  const { linearSession: s, workspace: w } = q.t;
  const allowed = new Set<string>();
  if (sessionIds.length === 0) return allowed;
  for (const repository of repositories) {
    const row = yield* q.one(
      q.orm
        .select({ one: sql`1` })
        .from(s)
        .innerJoin(w, eq(w.linearOrganizationId, s.organizationId))
        .where(
          and(
            inArray(s.sessionId, [...sessionIds]),
            isNotNull(s.teamId),
            sessionRepositoryAllowed(sql`lower(${repository})`),
          ),
        )
        .limit(1),
    );
    if (row !== undefined) allowed.add(repository);
  }
  return allowed;
}

export function* workspaceSessionRepositoryAllowedSteps(
  q: Q,
  workspaceId: string,
  sessionId: string,
  repository: string,
) {
  const { linearSession: s, workspace: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(w)
      .innerJoin(s, eq(s.organizationId, w.linearOrganizationId))
      .where(
        and(
          eq(w.id, workspaceId),
          eq(s.sessionId, sessionId),
          sessionRepositoryAllowed(sql`lower(${repository})`),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
