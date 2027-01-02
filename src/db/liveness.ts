import { and, asc, desc, eq, gt, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { JOB_KIND, TERMINAL_WORK_ITEM_STATES } from "../core";
import { checkHoldKey } from "./check-hold";
import type { Q } from "./db";
import { itemWorkspaceIdsSteps } from "./item-phase-sources";
import type { Job } from "./jobs";
import { jsonField } from "./json-text";
import { openQuestionFilter } from "./question-handoffs";

export function* unfinishedItemIdsSteps(q: Q, workspaceId?: string) {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES, "manual", "failed"])),
  );
  const ids = rows.map((row) => row.id);
  if (workspaceId === undefined) return ids;
  const owners = yield* itemWorkspaceIdsSteps(q, ids);
  return ids.filter((id) => owners.get(id) === workspaceId);
}

export function currentJobVersion() {
  return sql`(candidate.item_version = work_item.version OR candidate.queue = ${JOB_KIND.command}
    OR (candidate.queue = ${JOB_KIND.reverify} AND candidate.payload->>'verificationWaitRunId' = work_item.current_run_id)
    OR (candidate.item_version IS NULL AND candidate.queue <> ${JOB_KIND.reverify}))`;
}

export type ItemJob = Readonly<
  Pick<Job, "id" | "queue" | "createdAt" | "status" | "payload"> & { itemId: string | null }
>;
export type ItemQuestion = Readonly<{ itemId: string; id: string; createdAt: number }>;

export function* itemDriverFactsSteps(q: Q, ids: readonly string[], now: number) {
  const { workItem, question } = q.t;
  const job = alias(q.t.job, "candidate");
  const itemId = jsonField(job.payload, "itemId");
  const jobs = yield* q.all(
    q.orm
      .select({
        itemId,
        id: job.id,
        queue: job.queue,
        createdAt: job.createdAt,
        status: job.status,
        payload: job.payload,
      })
      .from(job)
      .innerJoin(workItem, eq(workItem.id, itemId))
      .where(
        and(
          inArray(itemId, [...ids]),
          currentJobVersion(),
          or(eq(job.status, "pending"), and(eq(job.status, "running"), gt(job.lockedUntil, now))),
        ),
      )
      .orderBy(desc(job.status), asc(job.createdAt), asc(job.id)),
  );
  const questions = yield* q.all(
    q.orm
      .select({
        itemId: question.itemId,
        id: question.id,
        createdAt: question.createdAt,
      })
      .from(question)
      .where(and(inArray(question.itemId, [...ids]), openQuestionFilter(q)))
      .orderBy(asc(question.createdAt), asc(question.id)),
  );
  return {
    jobs: Map.groupBy(jobs, (row) => row.itemId),
    questions: Map.groupBy(questions, (row) => row.itemId),
  };
}

/* Invariant: Every check that is stopped for a whole repository, by its key. */
export function* heldChecksSteps(q: Q) {
  const { closeoutCheckHold: hold } = q.t;
  const checks = yield* q.all(
    q.orm
      .select({
        checkId: hold.checkId,
        repository: hold.repository,
        line: hold.line,
        probeJobId: hold.probeJobId,
      })
      .from(hold)
      .where(isNotNull(hold.line)),
  );
  return new Map(checks.map((row) => [checkHoldKey(row.repository, row.checkId), row]));
}
