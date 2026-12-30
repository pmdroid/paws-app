import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Q } from "./db";
import {
  itemVisibleSql,
  itemVisibleWith,
  nativeItemIds,
  nativeItemVisibilityKey,
} from "./visible-items";
import { workspaceSessionIdsSteps, sessionRepositoriesAllowedSteps } from "./workspace-scope";
import { workForCommitSteps, workScopeSteps } from "./work-commit";

type Access = {
  workspaceId: string;
  userId: string;
  item: { id: string; sessionKey: string | null };
  repository: string;
  clientId: string;
};

export function* visibleSessionSteps(q: Q, input: Access) {
  const { workspaceId, userId, repository, item, clientId } = input;
  const scope = yield* workScopeSteps(q, item.id);
  if (scope?.workspaceId !== workspaceId || scope.repository !== repository) return null;
  const visible = yield* workspaceSessionIdsSteps(q, workspaceId, userId, clientId);
  if (!itemVisibleWith(item, visible)) return null;
  const allowed = yield* sessionRepositoriesAllowedSteps(q, visible, [repository]);
  if (allowed.has(repository)) return visible;
  return item.sessionKey ? null : nativeItemIds(visible).map(nativeItemVisibilityKey);
}

export function* searchSessionSteps(
  q: Q,
  input: Access & {
    visible: string[];
    rulesVersion: number;
    offset: number;
    words?: string;
    path?: string;
    commit?: string;
    session?: string;
  },
) {
  const { workspaceId, repository, item, words, path, commit, session } = input;
  const { sessionIndex: i, sessionPassage: p, workItem: w } = q.t;
  const matches = commit
    ? yield* workForCommitSteps(q, { workspaceId, repository, commit })
    : undefined;
  if (matches?.length === 0) return [];
  return yield* q.all(
    q.orm
      .select({ session: p.itemId, at: p.at, kind: p.kind, text: p.body, title: w.title })
      .from(p)
      .innerJoin(i, eq(i.itemId, p.itemId))
      .innerJoin(w, eq(w.id, p.itemId))
      .where(
        and(
          eq(p.workspaceId, workspaceId),
          eq(p.repository, repository),
          eq(i.workspaceId, workspaceId),
          eq(i.repository, repository),
          eq(i.state, "done"),
          eq(i.rulesVersion, input.rulesVersion),
          ne(p.itemId, item.id),
          itemVisibleSql(w, input.visible),
          session ? eq(p.itemId, session) : undefined,
          matches ? inArray(p.itemId, matches) : undefined,
          path ? sql`${p.paths} @> jsonb_build_array(${path}::text)` : undefined,
          words
            ? sql`${p.search} @@ plainto_tsquery('simple',regexp_replace(${words}, '[[:punct:]]+', ' ', 'g'))`
            : undefined,
        ),
      )
      .orderBy(...(session ? [p.seq] : [desc(p.at), p.itemId, p.seq]))
      .limit(11)
      .offset(input.offset),
  );
}
