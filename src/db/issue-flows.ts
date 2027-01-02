import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";
import { itemKeySql } from "./item-key";
import { enqueueJobOnceSteps } from "./jobs";
import {
  lockWorkflowRunSteps,
  WORK_KINDS,
  workflowRunSteps,
  type WorkflowRunRow,
} from "./workflows";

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

/* Invariant: The lock order is the work item, then its run. The caller has the item, and this takes the run. */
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

/* Why: Work from outside asks its flow for a rebased commit itself. */
const carried = (q: Q, itemId: AnyColumn, commit: SQL) => {
  const { mergeCarriedAccept: c } = q.t;
  return q.orm
    .select({ one: sql`1` })
    .from(c)
    .where(and(eq(c.itemId, itemId), eq(c.head, commit)));
};

/* Why: A wake can get lost with its job. These are open runs that didn't take in where their work is now, which commit passed
 * Closeout or what was merged, or whose first look or whose hand-over nobody took up. `before` leaves those alone that began just now. */
export function* overlookedFlowsSteps(
  q: Q,
  before: number,
  limit = 200,
): Steps<{ id: string; workspaceId: string }[]> {
  const { workflowRun: r, workflowStep: s, workItem: w, execution: e } = q.t;
  const use = sql<string>`${r.definition}->'steps'->${s.name}->>'use'`;
  const commit = sql<string>`${s.gives}->'value'->>'commit'`;
  const goesOn = inArray(s.state, ["ready", "running"]);
  const going = q.orm
    .select({ one: sql`1` })
    .from(s)
    .where(and(eq(s.runId, r.id), goesOn));
  return yield* q.all(
    q.orm
      .selectDistinct({ id: r.id, workspaceId: r.workspaceId })
      .from(r)
      .innerJoin(w, eq(w.id, r.itemId))
      .innerJoin(s, eq(s.runId, r.id))
      .where(
        and(
          isNull(r.endedAt),
          lt(r.updatedAt, before),
          or(
            and(ne(r.state, "running"), goesOn),
            and(eq(r.state, "running"), notExists(going)),
            and(
              eq(use, "paws/merge"),
              eq(w.state, "merged"),
              eq(s.state, "ready"),
              notExists(
                q.orm
                  .select({ one: sql`1` })
                  .from(e)
                  .where(and(eq(e.id, s.executionId), notInArray(e.kind, WORK_KINDS))),
              ),
            ),
            and(
              eq(use, "paws/closeout"),
              eq(w.state, "merge_queue"),
              isNotNull(w.acceptedHead),
              sql`${commit} is distinct from ${w.acceptedHead}`,
              notExists(carried(q, r.itemId, commit)),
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

/* Invariant: Started work always has an open run until it ends. What this finds is a fault. */
export function* startedWithoutRunSteps(q: Q): Steps<{ id: string; key: string }[]> {
  const { workflowRun: r, workItem: w } = q.t;
  const open = q.orm
    .select({ one: sql`1` })
    .from(r)
    .where(and(eq(r.itemId, w.id), isNull(r.endedAt)));
  return yield* q.all(
    q.orm
      .select({ id: w.id, key: itemKeySql(w) })
      .from(w)
      .where(
        and(
          notInArray(w.state, ["proposed", "planning", ...TERMINAL_WORK_ITEM_STATES]),
          notExists(open),
        ),
      )
      .orderBy(asc(w.id)),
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
