import { and, asc, desc, eq, gt, inArray, isNotNull, notInArray, or } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import { checkHoldKey } from "./check-hold";
import type { Q } from "./db";
import { itemWorkspaceIdsSteps } from "./item-phase-sources";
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

export function* itemDriverFactsSteps(q: Q, ids: string[], now: number) {
  const { job, question, closeoutCheckHold: hold } = q.t;
  const itemId = jsonField(job.payload, "itemId");
  const jobs = yield* q.all(
    q.orm
      .select({
        itemId,
        id: job.id,
        queue: job.queue,
        createdAt: job.createdAt,
        version: job.itemVersion,
        status: job.status,
        payload: job.payload,
      })
      .from(job)
      .where(
        and(
          inArray(itemId, ids),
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
      .where(and(inArray(question.itemId, ids), openQuestionFilter(q)))
      .orderBy(asc(question.createdAt), asc(question.id)),
  );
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
  return {
    jobs: Map.groupBy(jobs, (row) => row.itemId),
    questions: Map.groupBy(questions, (row) => row.itemId),
    checks: new Map(checks.map((row) => [checkHoldKey(row.repository, row.checkId), row])),
  };
}
