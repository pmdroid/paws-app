import { and, desc, eq, inArray, ne, sql, or, gte } from "drizzle-orm";
import { sessionSimilaritySteps } from "./session-embeddings";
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

type Search = Access & {
  visible: string[];
  rulesVersion: number;
  words?: string;
  path?: string;
  commit?: string;
  session?: string;
};

function* scopeSteps(q: Q, input: Search) {
  const { workspaceId, repository, item, path, commit, session } = input;
  const { sessionIndex: i, sessionPassage: p, workItem: w } = q.t;
  const matches = commit
    ? yield* workForCommitSteps(q, { workspaceId, repository, commit })
    : undefined;
  if (matches?.length === 0) return sql`false`;
  return and(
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
  );
}

export function* hasSessionEmbeddingsSteps(q: Q, input: Search, profile: string) {
  const { sessionIndex: i, sessionPassage: p, workItem: w } = q.t;
  const scope = yield* scopeSteps(q, input);
  return Boolean(
    yield* q.one(
      q.orm
        .select({ id: p.id })
        .from(p)
        .innerJoin(i, eq(i.itemId, p.itemId))
        .innerJoin(w, eq(w.id, p.itemId))
        .where(and(scope, eq(p.embeddingProfile, profile)))
        .limit(1),
    ),
  );
}

export function* searchSessionSteps(
  q: Q,
  input: Search & {
    offset: number;
    semantic?: { profile: string; vector: number[] };
  },
) {
  const { sessionIndex: i, sessionPassage: p, workItem: w } = q.t;
  const { words, session, semantic } = input;
  const scope = yield* scopeSteps(q, input);
  const terms = sql`plainto_tsquery('simple',regexp_replace(${words}, '[[:punct:]]+', ' ', 'g'))`;
  const fields = { session: p.itemId, at: p.at, kind: p.kind, text: p.body, title: w.title };
  if (!semantic || !words || session)
    return yield* q.all(
      q.orm
        .select(fields)
        .from(p)
        .innerJoin(i, eq(i.itemId, p.itemId))
        .innerJoin(w, eq(w.id, p.itemId))
        .where(and(scope, words ? sql`${p.search} @@ ${terms}` : undefined))
        .orderBy(...(session ? [p.seq] : [desc(p.at), p.itemId, p.seq]))
        .limit(11)
        .offset(input.offset),
    );

  const similarity = yield* sessionSimilaritySteps(q, semantic.profile, semantic.vector);
  const scores = q.orm
    .select({
      ...fields,
      seq: p.seq,
      similarity,
      lexical: sql<number>`ts_rank_cd(${p.search}, ${terms})`.as("lexical"),
    })
    .from(p)
    .innerJoin(i, eq(i.itemId, p.itemId))
    .innerJoin(w, eq(w.id, p.itemId))
    .where(scope)
    .as("scores");
  const tie = sql`${scores.at} desc, ${scores.session}, ${scores.seq}`;
  // Why: Cosine and text rank have different scales. In a 30-question Paws history comparison, a modest keyword lead kept more exact hits near the top.
  const floor = 0.3;
  const lexicalWeight = /[._/:#-]|[a-z][A-Z]/.test(words) ? 3 : 1.5;
  const rank = sql`
    (case when ${scores.similarity} >= ${floor} then 1.0 / (10 + row_number() over (order by ${scores.similarity} desc nulls last, ${tie})) else 0 end)
    + (case when ${scores.lexical} > 0 then ${lexicalWeight}::float / (10 + row_number() over (order by ${scores.lexical} desc, ${tie})) else 0 end)`;
  return yield* q.all(
    q.orm
      .select({
        session: scores.session,
        at: scores.at,
        kind: scores.kind,
        text: scores.text,
        title: scores.title,
      })
      .from(scores)
      .where(or(sql`${scores.lexical} > 0`, gte(scores.similarity, floor)))
      .orderBy(desc(rank), tie)
      .limit(11)
      .offset(input.offset),
  );
}
