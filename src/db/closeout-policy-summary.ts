import { and, eq, lt, sql } from "drizzle-orm";
import type { Db, Q } from "./db";
import { enqueueJobOnce } from "./jobs";
import { listWorkspaceIdsSteps } from "./workspace";
import { listWorkspaceRepositoryNamesSteps } from "./workspace-auth";

export const CLOSEOUT_POLICY_REFRESH = "closeout.policy.refresh";

export function enqueueCloseoutPolicyRefresh(store: Db, now: number) {
  return enqueueJobOnce(store, {
    queue: CLOSEOUT_POLICY_REFRESH,
    jobKey: CLOSEOUT_POLICY_REFRESH,
    recurringEveryMs: 15 * 60_000,
    now,
  });
}

export function* closeoutPolicySummariesSteps(q: Q, workspaceId: string) {
  const table = q.t.closeoutPolicySummary;
  const rows = yield* q.all(q.orm.select().from(table).where(eq(table.workspaceId, workspaceId)));
  return new Map(rows.map((row) => [row.repository, row]));
}

export function* closeoutPolicySummarySteps(q: Q, workspaceId: string, repository: string) {
  const table = q.t.closeoutPolicySummary;
  return yield* q.one(
    q.orm
      .select()
      .from(table)
      .where(
        and(eq(table.workspaceId, workspaceId), eq(table.repository, repository.toLowerCase())),
      ),
  );
}

type Observation = { commit: string | null; readAt: number };

export function* saveCloseoutPolicySummarySteps(
  q: Q,
  row: Q["t"]["closeoutPolicySummary"]["$inferInsert"],
  previous?: Observation | null,
) {
  const table = q.t.closeoutPolicySummary;
  const target = [table.workspaceId, table.repository];
  const insert = q.orm.insert(table).values({ ...row, repository: row.repository.toLowerCase() });
  const write =
    previous === null
      ? insert.onConflictDoNothing({ target })
      : insert.onConflictDoUpdate({
          target,
          set: {
            commit: row.commit ?? sql`${table.commit}`,
            readAt: row.readAt,
            summary: row.summary,
          },
          setWhere: previous
            ? and(
                eq(table.readAt, previous.readAt),
                sql`${table.commit} IS NOT DISTINCT FROM ${previous.commit}`,
              )
            : lt(table.readAt, row.readAt),
        });
  return Boolean(yield* q.one(write.returning({ repository: table.repository })));
}

export function* staleCloseoutPolicySteps(q: Q, now: number) {
  const cutoff = now - 6 * 60 * 60_000;
  let oldest: { workspaceId: string; repository: string; readAt: number } | undefined;
  for (const workspaceId of yield* listWorkspaceIdsSteps(q)) {
    const names = yield* listWorkspaceRepositoryNamesSteps(q, workspaceId);
    const summaries = yield* closeoutPolicySummariesSteps(q, workspaceId);
    for (const repository of names) {
      const saved = summaries.get(repository.toLowerCase());
      // Why: A summary saved by an older Paws doesn't name the stages that the policy uses.
      const summary = saved?.summary as { ok: boolean; stages?: unknown } | undefined;
      const complete =
        saved && (!summary?.ok || summary.stages !== undefined || saved.readAt >= now);
      const readAt = complete ? saved.readAt : -Infinity;
      if (readAt < cutoff && (!oldest || readAt < oldest.readAt))
        oldest = { workspaceId, repository, readAt };
    }
  }
  return oldest;
}
