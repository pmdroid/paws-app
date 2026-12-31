import { and, asc, desc, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";
import { enqueueJobOnceSteps } from "./jobs";
import { lockWorkflowRunSteps, workflowRunSteps, type WorkflowRunRow } from "./workflows";

/* Invariant: Takes in what happened to the item of a run. The payload has no `itemId`, so cancelling the jobs of the item leaves it alone. */
export const FLOW_QUEUE = "workflows.item";

function* openIdSteps(q: Q, itemId: string): Steps<string | null> {
  const { workflowRun: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: r.id })
      .from(r)
      .where(and(eq(r.itemId, itemId), isNull(r.endedAt))),
  );
  return row?.id ?? null;
}

export function* openFlowSteps<D>(q: Q, itemId: string): Steps<WorkflowRunRow<D> | null> {
  const id = yield* openIdSteps(q, itemId);
  return id === null ? null : yield* workflowRunSteps<D>(q, id);
}

/* Invariant: The lock order is the work item, then its run. This takes both. */
export function* lockOpenFlowSteps<D>(q: Q, itemId: string): Steps<WorkflowRunRow<D> | null> {
  const id = yield* openIdSteps(q, itemId);
  const run = id === null ? null : yield* lockWorkflowRunSteps<D>(q, id);
  return run?.endedAt === null ? run : null;
}

export function* newestFlowSteps<D>(q: Q, itemId: string): Steps<WorkflowRunRow<D> | null> {
  const { workflowRun: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: r.id })
      .from(r)
      .where(eq(r.itemId, itemId))
      .orderBy(desc(r.createdAt), desc(r.version), desc(r.id))
      .limit(1),
  );
  return row ? yield* workflowRunSteps<D>(q, row.id) : null;
}

/* Invariant: `because` is new for each reason to look. A job that runs already may have read the item before it changed. */
export function* wakeRunSteps(q: Q, run: string, because: string, now: number): Steps<void> {
  yield* enqueueJobOnceSteps(q, {
    queue: FLOW_QUEUE,
    jobKey: `flow:${run}:${because}`,
    payload: { run },
    now,
  });
}

export function* wakeFlowSteps(q: Q, itemId: string, because: string, now: number): Steps<void> {
  const run = yield* openIdSteps(q, itemId);
  if (run !== null) yield* wakeRunSteps(q, run, because, now);
}

/* Why: A wake can get lost with its job. These are open runs that didn't take in how their work ended, or whose first look or
 * whose hand-over nobody took up. `before` leaves those alone that began just now. */
export function* overlookedFlowsSteps(
  q: Q,
  before: number,
  limit = 200,
): Steps<{ id: string; workspaceId: string }[]> {
  const { workflowRun: r, workflowStep: s, workItem: w } = q.t;
  const use = sql<string>`${r.definition}->'steps'->${s.name}->>'use'`;
  return yield* q.all(
    q.orm
      .select({ id: r.id, workspaceId: r.workspaceId })
      .from(r)
      .innerJoin(w, eq(w.id, r.itemId))
      .innerJoin(s, eq(s.runId, r.id))
      .where(
        and(
          isNull(r.endedAt),
          lt(r.updatedAt, before),
          or(
            and(
              eq(use, "paws/merge"),
              inArray(w.state, [...TERMINAL_WORK_ITEM_STATES]),
              inArray(s.state, ["open", "running"]),
              isNull(s.executionId),
            ),
            and(
              eq(use, "paws/implement"),
              eq(w.state, "proposed"),
              notInArray(s.state, ["done", "skipped"]),
              or(eq(r.revision, 0), eq(s.state, "ready")),
            ),
          ),
        ),
      )
      .orderBy(asc(r.id))
      .limit(limit),
  );
}

export type IssueScope = { team: string | null; project: string | null; labels: string[] };
/* Invariant: What the tracker says about the issue, as it was when Paws read it last. */
export function* issueScopeSteps(q: Q, itemId: string): Steps<IssueScope> {
  const { workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ team: w.teamName, project: w.projectName, labels: w.labels })
      .from(w)
      .where(eq(w.id, itemId)),
  );
  return {
    team: row?.team ?? null,
    project: row?.project ?? null,
    labels: (row?.labels as string[] | null) ?? [],
  };
}
