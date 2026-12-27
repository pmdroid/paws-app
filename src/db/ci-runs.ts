import { and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q } from "./db";
import { itemKeySql } from "./item-key";
import { issueRefOf, linkedPullOf } from "./items";
import type { itemCiRun } from "./schema-pg";

export type CiRun = typeof itemCiRun.$inferSelect;
type CiTests = { name: string; location: string | null }[];
export type CiFailedJob = { id: number; name: string; tests: CiTests | null };
type Attempt = Omit<CiRun, "itemId">;

export function* ciRunItemsSteps(q: Q, owner: string, repo: string) {
  const { workItem: item, workItemRepository: binding, itemContinuation } = q.t;
  const linked = q.t.workItemLinkedPull;
  const rows = yield* q.all(
    q.orm
      .select({
        id: item.id,
        linearIssueId: item.linearIssueId,
        linearIdentifier: item.linearIdentifier,
        key: itemKeySql(item),
        taskKey: item.taskKey,
        branchName: item.branchName,
        issueProvider: item.issueProvider,
        issueExternalId: item.issueExternalId,
        issueKey: item.issueKey,
        issueUrl: item.issueUrl,
        continuesBranch: itemContinuation.branch,
        linkedNumber: linked.number,
        linkedBranch: linked.headBranch,
        linkedSha: linked.headSha,
      })
      .from(item)
      .innerJoin(binding, eq(item.id, binding.itemId))
      .leftJoin(itemContinuation, eq(item.id, itemContinuation.itemId))
      .leftJoin(linked, eq(item.id, linked.itemId))
      .orderBy(item.id)
      .where(
        and(
          sql`lower(${binding.owner}) = lower(${owner})`,
          sql`lower(${binding.repo}) = lower(${repo})`,
          notInArray(item.state, [...TERMINAL_WORK_ITEM_STATES, "failed"]),
        ),
      ),
  );
  return rows.map(({ linkedNumber, linkedBranch, linkedSha, ...row }) => ({
    ...row,
    issue: issueRefOf(row),
    linkedPull: linkedPullOf({ linkedNumber, linkedBranch, linkedSha }),
  }));
}

export function* recordCiRunSteps(q: Q, run: Attempt, itemIds: string[]) {
  const t = q.t.itemCiRun;
  yield* q.exec(
    q.orm
      .insert(t)
      .values(itemIds.map((itemId) => ({ ...run, itemId })))
      .onConflictDoUpdate({
        target: [t.itemId, t.head, t.kind],
        set: run,
        setWhere: sql`(${t.runId}, ${t.attempt}) < (excluded.run_id, excluded.attempt)
        OR (${t.runId} = excluded.run_id AND ${t.attempt} = excluded.attempt
          AND ${t.completedAt} IS NULL
          AND (excluded.completed_at IS NOT NULL
            OR (${t.status} <> 'in_progress'
              AND (excluded.status = 'in_progress' OR ${t.updatedAt} < excluded.updated_at))))`,
      }),
  );
}

function currentAttempt(q: Q, run: Attempt, ids: string[]) {
  const t = q.t.itemCiRun;
  return and(
    inArray(t.itemId, ids),
    eq(t.head, run.head),
    eq(t.kind, run.kind),
    eq(t.runId, run.runId),
    eq(t.attempt, run.attempt),
  );
}

export function* ciRunJobsSteps(q: Q, run: Attempt, ids: string[]) {
  const t = q.t.itemCiRun;
  const rows = yield* q.all(
    q.orm
      .select({ jobs: t.failedJobs })
      .from(t)
      .where(currentAttempt(q, run, ids)),
  );
  return rows.length === 0 ? undefined : (rows.find((row) => row.jobs !== null)?.jobs ?? null);
}

export function* saveCiRunJobsSteps(q: Q, run: Attempt, ids: string[], failedJobs: CiFailedJob[]) {
  const t = q.t.itemCiRun;
  yield* q.exec(
    q.orm
      .update(t)
      .set({ failedJobs })
      .where(and(currentAttempt(q, run, ids), isNull(t.failedJobs))),
  );
}

export function* updateCiJobLogSteps(
  q: Q,
  run: Attempt,
  ids: string[],
  jobId: number,
  tests: CiTests,
) {
  const t = q.t.itemCiRun;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(t)
      .where(currentAttempt(q, run, ids))
      .orderBy(t.itemId)
      .for("update"),
  );
  const jobs = rows.flatMap((row) => row.failedJobs ?? []).filter((job) => job.id === jobId);
  if (!jobs.length || (tests.length === 0 && jobs.some((job) => job.tests !== null))) return false;
  for (const row of rows) {
    const failedJobs = row.failedJobs?.map((job) => (job.id === jobId ? { ...job, tests } : job));
    if (failedJobs)
      yield* q.exec(
        q.orm
          .update(t)
          .set({ failedJobs })
          .where(currentAttempt(q, run, [row.itemId])),
      );
  }
  return true;
}

export function* listItemCiRunsSteps(q: Q, itemIds: string[]) {
  const t = q.t.itemCiRun;
  return yield* q.all(
    q.orm
      .select()
      .from(t)
      .where(inArray(t.itemId, itemIds))
      .orderBy(desc(t.updatedAt), desc(t.runId)),
  );
}
