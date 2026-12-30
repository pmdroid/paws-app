import { and, desc, eq, ne, inArray, isNull, lte, or, isNotNull, sql } from "drizzle-orm";
import type { Q } from "./db";

type Scope = { workspaceId: string; repository: string };

function pending(q: Q, version: number) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  return and(
    eq(i.workspaceId, p.workspaceId),
    eq(i.repository, p.repository),
    eq(i.state, "done"),
    eq(i.rulesVersion, version),
    // Security: Changed-file lists are local filters and must not be submitted for embedding.
    ne(p.kind, "change"),
    isNull(p.embeddingProfile),
    lte(p.embedAfter, Date.now()),
  );
}

export function* pendingEmbeddingScopesSteps(q: Q, version: number, workspaces: string[]) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  return yield* q.all(
    q.orm
      .selectDistinct({ workspaceId: p.workspaceId, repository: p.repository })
      .from(p)
      .innerJoin(i, eq(i.itemId, p.itemId))
      .where(and(inArray(p.workspaceId, workspaces), pending(q, version))),
  );
}

export function* claimSessionEmbeddingsSteps(q: Q, scope: Scope, version: number) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: p.id, body: p.body })
      .from(p)
      .innerJoin(i, eq(i.itemId, p.itemId))
      .where(
        and(
          pending(q, version),
          eq(p.workspaceId, scope.workspaceId),
          eq(p.repository, scope.repository),
        ),
      )
      .orderBy(desc(p.at), p.id)
      .limit(16)
      .for("update", { of: p, skipLocked: true }),
  );
  // Why: Workers release their locks before the network call. A crash or provider failure leaves a bounded delay.
  const lease = Date.now() + 300_000;
  if (rows.length)
    yield* q.exec(
      q.orm
        .update(p)
        .set({ embedAfter: lease })
        .where(
          inArray(
            p.id,
            rows.map((r) => r.id),
          ),
        ),
    );
  return { rows, lease };
}

export function* saveSessionEmbeddingsSteps(
  q: Q,
  workspaceId: string,
  profile: string,
  lease: number,
  rows: { id: string; embedding: number[] }[],
) {
  const p = q.t.sessionPassage;
  // Invariant: Hiding or reindexing deletes these ids. Revoking permission clears the lease.
  for (const { id, embedding } of rows)
    yield* q.exec(
      q.orm
        .update(p)
        .set({ embedding, embeddingProfile: profile, embedAfter: 0 })
        .where(and(eq(p.workspaceId, workspaceId), eq(p.id, id), eq(p.embedAfter, lease))),
    );
}

export function* clearSessionEmbeddingsSteps(q: Q, workspaceId: string) {
  const p = q.t.sessionPassage;
  yield* q.exec(
    q.orm
      .update(p)
      .set({ embedding: null, embeddingProfile: null, embedAfter: 0 })
      .where(
        and(
          eq(p.workspaceId, workspaceId),
          or(isNotNull(p.embeddingProfile), sql`${p.embedAfter} > 0`),
        ),
      ),
  );
}

export function* sessionSimilaritySteps(q: Q, profile: string, vector: number[]) {
  const p = q.t.sessionPassage;
  // Why: Keep one portable storage format. Where installed, pgvector computes cosine in native code.
  const extension = yield* q.one(
    q.orm
      .select({ installed: sql<boolean>`true` })
      .from(sql`pg_extension`)
      .where(sql`extname = 'vector' and to_regtype('vector') is not null`),
  );
  const similarity = extension
    ? sql`1 - (${p.embedding}::vector <=> ${JSON.stringify(vector)}::vector)`
    : sql`(select sum(v * x) from unnest(${p.embedding}, ${"{" + vector.join(",") + "}"}::real[]) as dims(v,x))`;
  return sql<number | null>`case when ${p.embeddingProfile} = ${profile} then ${similarity} end`.as(
    "similarity",
  );
}
