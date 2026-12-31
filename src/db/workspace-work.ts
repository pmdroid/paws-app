import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  lt,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { Q, Steps } from "./db";

const fullName = (q: Q) => {
  const { workItemRepository: p } = q.t;
  return sql<string>`lower(${p.owner} || '/' || ${p.repo})`;
};
/* Security: The same as `ownerWorkspaceSteps`: the workspace that started the work, or else one of its owner. */
const workspaceWork = (q: Q, workspaceId: string) => {
  const { workItem: w, workStart: s, workspaceMember: m } = q.t;
  const started = q.orm.select({ one: s.itemId }).from(s).where(eq(s.itemId, w.id));
  const here = q.orm
    .select({ one: s.itemId })
    .from(s)
    .where(and(eq(s.itemId, w.id), eq(s.workspaceId, workspaceId)));
  const member = q.orm
    .select({ one: m.userId })
    .from(m)
    .where(and(eq(m.userId, w.ownerUserId), eq(m.workspaceId, workspaceId)));
  return or(exists(here), and(notExists(started), exists(member)));
};
const lower = (names: readonly string[]) => names.map((name) => name.toLowerCase());
export type Counted = { title: string; group: string | null; count: number };

/* Invariant: Only finished checks count, and reviews aren't checks. */
export function* failedCheckCountsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; from: number; to: number },
): Steps<Counted[]> {
  if (!of.repositories.length) return [];
  const { closeoutStep: s, closeoutProgress: c, workItem: w, workItemRepository: p } = q.t;
  return yield* q.all(
    q.orm
      .select({ title: s.stepId, group: w.teamName, count: count() })
      .from(s)
      .innerJoin(c, eq(c.id, s.progressId))
      .innerJoin(w, eq(w.id, c.itemId))
      .innerJoin(p, eq(p.itemId, w.id))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(fullName(q), lower(of.repositories)),
          inArray(s.state, ["failed", "exhausted"]),
          sql`${s.kind} <> 'review'`,
          gte(s.finishedAt, of.from),
          lt(s.finishedAt, of.to),
        ),
      )
      .groupBy(s.stepId, w.teamName)
      .orderBy(desc(count()), asc(s.stepId))
      .limit(100),
  );
}

export function* reviewFindingCountsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; from: number; to: number },
): Steps<Counted[]> {
  if (!of.repositories.length) return [];
  const { reviewFinding: f, reviewFindingItem: i, workItem: w } = q.t;
  return yield* q.all(
    q.orm
      .select({ title: f.bugClass, group: w.teamName, count: count() })
      .from(i)
      .innerJoin(f, eq(f.id, i.findingId))
      .innerJoin(w, eq(w.id, i.itemId))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(sql`lower(${f.repository})`, lower(of.repositories)),
          gte(i.seenAt, of.from),
          lt(i.seenAt, of.to),
        ),
      )
      .groupBy(f.bugClass, w.teamName)
      .orderBy(desc(count()), asc(f.bugClass))
      .limit(100),
  );
}

export type FoundWork = { id: string; title: string; url: string | null; group: string | null };
/* Why: A few rare words of the text have to stand in the title. That is enough to show a person what may be the same. */
export function* findWorkByWordsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; words: readonly string[] },
): Steps<FoundWork[]> {
  if (!of.repositories.length || !of.words.length) return [];
  const { workItem: w, workItemRepository: p } = q.t;
  const hits = sql<number>`(${sql.join(
    of.words.map((word) => sql`(position(${word} in lower(${w.title})) > 0)::int`),
    sql` + `,
  )})`;
  return yield* q.all(
    q.orm
      .select({ id: w.id, title: w.title, url: w.issueUrl, group: w.teamName })
      .from(w)
      .innerJoin(p, eq(p.itemId, w.id))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(fullName(q), lower(of.repositories)),
          sql`${hits} >= ${Math.min(2, of.words.length)}`,
        ),
      )
      .orderBy(desc(hits), desc(w.createdAt))
      .limit(10),
  );
}
