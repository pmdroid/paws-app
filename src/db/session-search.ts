import { and, desc, eq, inArray, ne, sql, or, gte, isNotNull } from "drizzle-orm";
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
  const fields = { session: p.itemId, at: p.at, kind: p.kind, text: p.body, title: w.title };
  if (!words || session)
    return yield* q.all(
      q.orm
        .select(fields)
        .from(p)
        .innerJoin(i, eq(i.itemId, p.itemId))
        .innerJoin(w, eq(w.id, p.itemId))
        .where(scope)
        .orderBy(...(session ? [p.seq] : [desc(p.at), p.itemId, p.seq]))
        .limit(11)
        .offset(input.offset),
    );

  // Security: Even the document frequencies and average length must exclude inaccessible work.
  const eligible = q.orm
    .$with("eligible")
    .as(
      q.orm
        .select({ id: p.id, wordCount: p.wordCount })
        .from(p)
        .innerJoin(i, eq(i.itemId, p.itemId))
        .innerJoin(w, eq(w.id, p.itemId))
        .where(scope),
    );
  const corpus = q.orm
    .select({
      size: sql<number>`count(*)::float8`.as("documents"),
      average: sql<number>`avg(${eligible.wordCount})::float8`.as("average_length"),
    })
    .from(eligible)
    .as("corpus");

  // Why: Build the OR query from parsed lexemes so punctuation is data, never query syntax.
  const normalized = sql`regexp_replace(${words}, '[[:punct:]]+', ' ', 'g')`;
  const terms = sql`tsvector_to_array(to_tsvector('simple',${normalized}))`;
  const anyTerm = sql`replace(plainto_tsquery('simple',${normalized})::text, ' & ', ' | ')::tsquery`;
  // Invariant: unnest(tsvector) emits one row per distinct term per passage. Positions count repeats.
  const hits = q.orm
    .select({
      id: p.id,
      length: eligible.wordCount,
      frequency: sql<number>`cardinality(term.positions)`.as("frequency"),
      documents: sql<number>`count(*) over (partition by term.lexeme)`.as("document_frequency"),
    })
    .from(p)
    .innerJoin(eligible, eq(eligible.id, p.id))
    .innerJoin(sql`unnest(${p.search}) as term`, sql`term.lexeme = any(${terms})`)
    .where(sql`${p.search} @@ ${anyTerm}`)
    .as("hits");

  // Why: BM25 dampens repeated words and normalizes for passage length (k1 = 1.2, b = 0.75).
  const idf = sql`ln(1 + (${corpus.size} - ${hits.documents} + 0.5) / (${hits.documents} + 0.5))`;
  const penalty = sql`1.2 * (0.25 + 0.75 * ${hits.length} / nullif(${corpus.average}, 0))`;
  const lexical = q.orm
    .select({
      id: hits.id,
      complete: sql<boolean>`count(*) = cardinality(${terms})`.as("complete"),
      score:
        sql<number>`sum(${idf} * ${hits.frequency} * 2.2 / (${hits.frequency} + ${penalty}))`.as(
          "bm25",
        ),
    })
    .from(hits)
    .innerJoin(corpus, sql`true`)
    .groupBy(hits.id)
    .as("lexical");

  if (!semantic)
    return yield* q.all(
      q.orm
        .with(eligible)
        .select(fields)
        .from(lexical)
        .innerJoin(p, eq(p.id, lexical.id))
        .innerJoin(w, eq(w.id, p.itemId))
        .orderBy(desc(lexical.score), desc(p.at), p.itemId, p.seq)
        .limit(11)
        .offset(input.offset),
    );

  const similarity = yield* sessionSimilaritySteps(q, semantic.profile, semantic.vector);
  // Why: A full join keeps both kinds of hits and avoids a nested scan of every lexical hit for every vector.
  const dense = q.orm
    .select({ id: p.id, similarity })
    .from(p)
    .innerJoin(eligible, eq(eligible.id, p.id))
    .where(eq(p.embeddingProfile, semantic.profile))
    .as("dense");
  const scores = q.orm
    .select({
      ...fields,
      seq: p.seq,
      similarity: dense.similarity,
      lexical: lexical.score,
      complete: lexical.complete,
    })
    .from(lexical)
    .fullJoin(dense, eq(lexical.id, dense.id))
    .innerJoin(p, eq(p.id, sql`coalesce(${lexical.id}, ${dense.id})`))
    .innerJoin(w, eq(w.id, p.itemId))
    .as("scores");
  const tie = sql`${scores.at} desc, ${scores.session}, ${scores.seq}`;
  // Why: Full matches keep the identifier boost. A partial match on a common word should not outrank a strong paraphrase.
  const floor = 0.3;
  const fullWeight = /[._/:#-]|[a-z][A-Z]/.test(words) ? 3 : 1.5;
  const weight = sql`case when ${scores.complete} then ${fullWeight}::float8 else 1.0 / 1.5 end`;
  const rank = sql`
    (case when ${scores.similarity} >= ${floor} then 1.0 / (10 + row_number() over (order by ${scores.similarity} desc nulls last, ${tie})) else 0 end)
    + (case when ${scores.lexical} > 0 then (${weight}) / (10 + row_number() over (order by ${scores.lexical} desc nulls last, ${tie})) else 0 end)`;
  return yield* q.all(
    q.orm
      .with(eligible)
      .select({
        session: scores.session,
        at: scores.at,
        kind: scores.kind,
        text: scores.text,
        title: scores.title,
      })
      .from(scores)
      .where(or(isNotNull(scores.lexical), gte(scores.similarity, floor)))
      .orderBy(desc(rank), tie)
      .limit(11)
      .offset(input.offset),
  );
}
