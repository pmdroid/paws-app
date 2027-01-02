import { isAtSql } from "./work-at";
import { alias } from "drizzle-orm/pg-core";
import { and, eq, gt, sql } from "drizzle-orm";
import { type Q } from "./db";
import { itemVersionOf, jsonItemId, type Job } from "./jobs";

function leased(q: Q, job: Job, now: number) {
  const { job: jobTable } = q.t;
  return and(
    eq(jobTable.id, job.id),
    eq(jobTable.status, "running"),
    eq(jobTable.lockedBy, job.lockedBy ?? sql`NULL`),
    gt(jobTable.lockedUntil, now),
  );
}

export function* replaceLeasedJobPayloadSteps(q: Q, job: Job, payload: unknown, now: number) {
  const { job: jobTable } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(jobTable)
      .set({ payload: payload })
      .where(leased(q, job, now))
      .returning({ id: jobTable.id }),
  );
  return rows.length > 0;
}

export function* refreshVerificationJobVersionSteps(q: Q, job: Job, runId: string, now: number) {
  const { job: jobTable } = q.t;
  const itemId = jsonItemId(sql`${jobTable.payload}`);
  const rows = yield* q.all(
    q.orm
      .update(jobTable)
      .set({ itemVersion: itemVersionOf(sql`${jobTable.payload}`) })
      .where(
        and(
          leased(q, job, now),
          sql`EXISTS(SELECT 1 FROM work_item i WHERE i.id=${itemId}
              AND i.current_run_id=${runId} AND i.cancel_requested=0
              AND ${isAtSql(q, alias(q.t.workItem, "i"), "closeout", "delivery")})`,
        ),
      )
      .returning({ id: jobTable.id }),
  );
  return rows.length > 0;
}
