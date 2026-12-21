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

export function* workspaceSessionCandidatesSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  clientId: string,
  checkAccess = false,
): Steps<string[]> {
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
          not(sessionRepositoryAllowed(sql`lower(${r.owner} || '/' || ${r.repo})`)),
        ),
      ),
  );
  const rows = yield* q.all(
    q.orm
      .select({ sessionId: s.sessionId })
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
      )
      .orderBy(asc(s.sessionId)),
  );
  return rows.map((row) => row.sessionId);
}

export function* workspaceSessionIdsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  clientId: string,
): Steps<string[]> {
  const sessions = yield* workspaceSessionCandidatesSteps(q, workspaceId, userId, clientId, true);
  const native = yield* workspaceNativeItemKeysSteps(q, workspaceId, userId);
  return [...sessions, ...native];
}

/**
 * Work with no source that a usable member of the workspace may see. Every member works on every
 * connected repository, so they see all of the workspace's work that started in Paws.
 */
export function* workspaceNativeItemKeysSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<string[]> {
  const { workStart: ws, workItem: i, workspaceMember: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: ws.itemId })
      .from(ws)
      .innerJoin(i, eq(i.id, ws.itemId))
      .innerJoin(m, and(eq(m.workspaceId, ws.workspaceId), eq(m.userId, userId)))
      .where(
        and(eq(ws.workspaceId, workspaceId), isNull(i.sessionKey), workspaceMemberUsableWhere(m)),
      )
      .orderBy(asc(ws.itemId)),
  );
  return rows.map((row) => nativeItemVisibilityKey(row.itemId));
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

export async function sessionRepositoriesAllowed(
  store: Db,
  sessionIds: readonly string[],
  repositories: readonly string[],
): Promise<Set<string>> {
  return store.run((q) => sessionRepositoriesAllowedSteps(q, sessionIds, repositories));
}

/** Whether the session belongs to the workspace and its team may use the repository. */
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
