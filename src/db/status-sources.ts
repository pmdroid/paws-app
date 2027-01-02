import { isAtSql } from "./work-at";
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { DEFAULT_LEASE_MS, type CloseoutStepState } from "../core";
import { redactAgentText } from "../runner-protocol";
import { agentLabel } from "./agent-id";
import type { Q, Steps } from "./db";
import {
  MERGE_EXECUTION,
  PULL_EXECUTION,
  type MergeInput,
  type PullInput,
} from "./delivery-executions";
import { isOpenExecution, type Execution, type ExecutionState } from "./executions";
import type { FixOutcome, FixReason } from "./fix-records";
import { itemPhaseSourcesSteps, type ItemPhaseSources } from "./item-phase-sources";
import { executionJobKey } from "./jobs";
import { fixTriesSteps, type FixTries } from "./restart";
import { listWaitsSteps, type WaitRecord } from "./wait-record";
import { newIssueFact, type NewIssueFact } from "./work-issue";
import { WORK_KINDS, type WorkflowRunHead, type WorkflowStepRow } from "./workflows";

export type StatusItem = Readonly<{
  acceptedHead: string | null;
  /* Invariant: The name of the agent that has the work now. */
  agent: string | null;
  /* Invariant: Whose work it is. Before anybody started it, that is the person who wrote or handed it over. */
  starter: Readonly<{ id: string; name: string | null }> | null;
  /* Invariant: A draft is opened early for CI and doesn't count as the pull request of the work. */
  pull: "draft" | "open" | null;
  pullNumber: number | null;
  /* Invariant: A call is out that opens the pull request or gives it the accepted commit. */
  publishes: boolean;
  /* Invariant: The merge call that isn't over. Each start after the first only looks at what came of it. */
  merge: Readonly<{
    state: ExecutionState;
    starts: number;
    number: number;
    queue: boolean;
  }> | null;
  /* Invariant: The newest Closeout, without what it prepares and what it left out. */
  closeout: Readonly<{
    head: string;
    open: boolean;
    accepted: boolean;
    checks: readonly Readonly<{ id: string; state: CloseoutStepState; note: string | null }>[];
  }> | null;
  waits: readonly WaitRecord[];
  /* Invariant: Not answered and not cancelled, the oldest first. Only an open one can be answered now. */
  questions: readonly Readonly<{ id: string; status: string; body: string; createdAt: number }>[];
  rounds: readonly Readonly<{
    reason: FixReason;
    round: number;
    endedAt: number | null;
    outcome: FixOutcome | null;
  }>[];
  tries: FixTries | null;
  /* Invariant: The work was split, and a sub-issue of it is not merged yet. */
  parts: boolean;
  /* Invariant: The tracker issue that Paws makes before this work starts. Null once the work has it, or when nobody started the work. */
  newIssue: NewIssueFact | null;
}>;
export type StatusItems = Readonly<{
  phases: ItemPhaseSources;
  items: ReadonlyMap<string, StatusItem>;
}>;

/* Security: The output of a check can hold a secret over several lines, so it is cleaned as a whole. */
const noteOf = (tail: string | null) =>
  tail === null
    ? null
    : (redactAgentText(tail)
        .split("\n")
        .findLast((line) => line.trim())
        ?.trim() ?? null);

function* closeoutsSteps(
  q: Q,
  ids: readonly string[],
): Steps<Map<string, NonNullable<StatusItem["closeout"]>>> {
  const { closeoutProgress: p, closeoutStep: s } = q.t;
  const newest = yield* q.all(
    q.orm
      .selectDistinctOn([p.itemId], {
        ...{ id: p.id, itemId: p.itemId, head: p.head },
        ...{ decision: p.decision, finishedAt: p.finishedAt },
      })
      .from(p)
      .where(and(inArray(p.itemId, [...ids]), sql`${p.decision} IS DISTINCT FROM 'superseded'`))
      .orderBy(p.itemId, desc(p.updatedAt), desc(p.id)),
  );
  const checks = Map.groupBy(
    yield* q.all(
      q.orm
        .select({
          ...{ progressId: s.progressId, id: s.stepId, state: s.state },
          tail: sql<string | null>`CASE WHEN ${s.state} = 'running' THEN ${s.liveTail} END`,
        })
        .from(s)
        .where(
          and(
            inArray(
              s.progressId,
              newest.map(({ id }) => id),
            ),
            ne(s.kind, "setup"),
            ne(s.state, "skipped"),
          ),
        )
        .orderBy(asc(s.ordinal), asc(s.stepId)),
    ),
    (row) => row.progressId,
  );
  return new Map(
    newest.map(({ id, itemId, head, decision, finishedAt }) => [
      itemId,
      {
        ...{ head, open: finishedAt === null, accepted: decision === "accepted" },
        checks: (checks.get(id) ?? []).map((row) => ({
          ...{ id: row.id, state: row.state, note: noteOf(row.tail) },
        })),
      },
    ]),
  );
}

const mergeOf = (state: ExecutionState, starts: number, { number, queue }: MergeInput) =>
  ({ state, starts, number, queue: queue === true }) as const;
/* Invariant: The calls to the code host that aren't over, by their key. A key has at most one. */
function* deliveriesSteps(
  q: Q,
  items: readonly Readonly<{ id: string; workspaceId: string | null }>[],
) {
  const { execution: e } = q.t;
  const keys = items.flatMap(({ id }) => [`${MERGE_EXECUTION}:${id}`, `${PULL_EXECUTION}:${id}`]);
  const workspaces = [...new Set(items.flatMap(({ workspaceId }) => workspaceId ?? []))];
  const rows = yield* q.all(
    q.orm
      .selectDistinctOn([e.workspaceId, e.key], {
        ...{ key: e.key, state: e.state, starts: e.starts, input: e.input },
      })
      .from(e)
      .where(and(inArray(e.workspaceId, workspaces), inArray(e.key, keys)))
      .orderBy(e.workspaceId, e.key, desc(e.number)),
  );
  return new Map(rows.flatMap((row) => (isOpenExecution(row.state) ? [[row.key, row]] : [])));
}

/* Invariant: What the status of many pieces of work needs, in a fixed number of queries. It writes nothing. */
export function* statusItemsSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<StatusItems> {
  const { workItem: i, workStart: w, workspaceUser: u, itemPullRequest: p } = q.t;
  const { question, fixRecord, run, issueSplit: s, workIssue: n } = q.t;
  const ids = [...itemIds];
  const phases = yield* itemPhaseSourcesSteps(q, ids, now);
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ id: i.id, acceptedHead: i.acceptedHead },
        ...{ owner: i.ownerUserId, proposedBy: w.proposedBy, draft: p.draft },
        ...{ pullNumber: p.pullNumber, agent: run.agent },
        newIssue: {
          ...{ state: n.state, label: n.label, reason: n.reason },
          ...{ nextAt: n.nextAt, updatedAt: n.updatedAt, createdAt: n.createdAt },
        },
      })
      .from(i)
      .leftJoin(w, eq(w.itemId, i.id))
      .leftJoin(p, eq(p.itemId, i.id))
      .leftJoin(run, eq(run.id, i.currentRunId))
      .leftJoin(n, and(eq(n.itemId, i.id), isAtSql(q, i, "start")))
      .where(inArray(i.id, ids)),
  );
  const starters = rows.flatMap(({ owner, proposedBy }) => owner ?? proposedBy ?? []);
  const people = yield* q.all(
    q.orm
      .select({ id: u.id, name: u.name })
      .from(u)
      .where(inArray(u.id, [...new Set(starters)])),
  );
  const names = new Map(people.map(({ id, name }) => [id, name]));
  const waits = Map.groupBy(yield* listWaitsSteps(q, ids), (row) => row.itemId);
  const questions = Map.groupBy(
    yield* q.all(
      q.orm
        .select({
          ...{ itemId: question.itemId, id: question.id, status: question.status },
          ...{ body: question.body, createdAt: question.createdAt },
        })
        .from(question)
        .where(
          and(
            inArray(question.itemId, ids),
            ne(question.status, "answered"),
            isNull(question.cancelledAt),
          ),
        )
        .orderBy(asc(question.createdAt), asc(question.id)),
    ),
    (row) => row.itemId,
  );
  const rounds = Map.groupBy(
    yield* q.all(
      q.orm
        .select({
          ...{ itemId: fixRecord.itemId, reason: fixRecord.reason, round: fixRecord.round },
          ...{ endedAt: fixRecord.endedAt, outcome: fixRecord.outcome },
        })
        .from(fixRecord)
        .where(inArray(fixRecord.itemId, ids))
        .orderBy(asc(fixRecord.startedAt), asc(fixRecord.id)),
    ),
    (row) => row.itemId,
  );
  const tries = yield* fixTriesSteps(q, ids);
  const closeouts = yield* closeoutsSteps(q, ids);
  const deliveries = yield* deliveriesSteps(q, phases.items);
  const splits = yield* q.all(
    q.orm
      .select({ itemId: s.itemId })
      .from(s)
      .where(
        and(inArray(s.itemId, ids), inArray(s.status, ["approved", "auto"]), isNull(s.closedAt)),
      ),
  );
  const split = new Set(splits.map(({ itemId }) => itemId));
  const items = rows.map(({ id, acceptedHead, owner, proposedBy, draft, ...row }) => {
    const publish = deliveries.get(`${PULL_EXECUTION}:${id}`)?.input as PullInput | undefined;
    const merge = deliveries.get(`${MERGE_EXECUTION}:${id}`);
    const starter = owner ?? proposedBy;
    const item: StatusItem = {
      acceptedHead,
      starter: starter === null ? null : { id: starter, name: names.get(starter) ?? null },
      agent: row.agent === null ? null : agentLabel(q, row.agent),
      pull: draft === null ? null : draft ? "draft" : "open",
      pullNumber: row.pullNumber,
      publishes: publish !== undefined && !publish.early,
      merge: merge ? mergeOf(merge.state, merge.starts, merge.input as MergeInput) : null,
      closeout: closeouts.get(id) ?? null,
      waits: waits.get(id) ?? [],
      questions: questions.get(id) ?? [],
      rounds: (rounds.get(id) ?? []) as StatusItem["rounds"],
      tries: tries.get(id) ?? null,
      parts: split.has(id),
      newIssue: newIssueFact(row.newIssue),
    };
    return [id, item] as const;
  });
  return { phases, items: new Map(items) };
}

/* Security: What the question "may this person see it?" needs. It holds no word that a step or a person wrote. */
export type StatusRunHead = Pick<
  WorkflowRunHead,
  "id" | "workspaceId" | "team" | "itemId" | "closed" | "state" | "createdAt" | "endedAt"
> &
  Readonly<{ repositories: readonly string[]; repository: string | null }>;

const headOf = (q: Q) => {
  const { workflowRun: r } = q.t;
  return {
    ...{ id: r.id, workspaceId: r.workspaceId, team: r.team, itemId: r.itemId },
    ...{ closed: r.closed, state: r.state, createdAt: r.createdAt, endedAt: r.endedAt },
    repositories: sql<string[]>`coalesce(${r.definition}->'repositories', '[]'::jsonb)`,
    repository: sql<string | null>`${r.input}->'value'->>'repository'`,
  };
};

/* Invariant: The same run of each piece of work that `newestFlowSteps` gives. */
export function* newestFlowHeadsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, StatusRunHead>> {
  const { workflowRun: r } = q.t;
  const rows: StatusRunHead[] = yield* q.all(
    q.orm
      .selectDistinctOn([r.itemId], headOf(q))
      .from(r)
      .where(inArray(r.itemId, [...itemIds]))
      .orderBy(r.itemId, desc(r.createdAt), desc(r.version), desc(r.id)),
  );
  return new Map(rows.map((row) => [row.itemId!, row]));
}

export function* workflowHeadsSteps(q: Q, ids: readonly string[]): Steps<StatusRunHead[]> {
  const { workflowRun: r } = q.t;
  return yield* q.all(
    q.orm
      .select(headOf(q))
      .from(r)
      .where(inArray(r.id, [...ids])),
  );
}

export type StatusExecution = Pick<
  Execution,
  | "id"
  | "number"
  | "state"
  | "errors"
  | "starts"
  | "deadlineAt"
  | "setupSince"
  | "createdAt"
  | "endedAt"
> &
  Readonly<{
    reason: string | null;
    /* Invariant: Null when no job has the execution now. */
    lease: Readonly<{ until: number; lastSignalAt: number }> | null;
    /* Invariant: When a parked execution is looked at again. */
    nextAt: number | null;
  }>;
export type StatusStep = Pick<WorkflowStepRow, "state" | "reason" | "setupSince"> &
  Readonly<{ execution: StatusExecution | null }>;
export type StatusRun<D> = Readonly<{
  definition: D;
  steps: Readonly<Record<string, StatusStep>>;
}>;

/* Security: The caller asked before which of these runs the person may see, and names them in `seen`. Only of those are the words
 * read that a step, a plugin or a person wrote. */
export function* statusRunsSteps<D>(
  q: Q,
  ids: readonly string[],
  seen: readonly string[],
): Steps<Map<string, StatusRun<D>>> {
  const { workflowRun: r, workflowStep: s, execution: e, job } = q.t;
  const runs = yield* q.all(
    q.orm
      .select({ id: r.id, definition: r.definition })
      .from(r)
      .where(inArray(r.id, [...ids])),
  );
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ runId: s.runId, name: s.name, state: s.state },
        ...{ id: e.id, number: e.number, execution: e.state, errors: e.errors, starts: e.starts },
        ...{ deadlineAt: e.deadlineAt, createdAt: e.createdAt, endedAt: e.endedAt },
        ...{ setupSince: s.setupSince, heldSince: e.setupSince },
      })
      .from(s)
      .leftJoin(e, and(eq(e.id, s.executionId), notInArray(e.kind, WORK_KINDS)))
      .where(inArray(s.runId, [...ids])),
  );
  const keys = rows.flatMap(({ id }) => (id === null ? [] : executionJobKey(id)));
  const jobs = new Map(
    (yield* q.all(
      q.orm
        .select({
          ...{ key: job.jobKey, status: job.status },
          ...{ runAt: job.runAt, lockedUntil: job.lockedUntil },
        })
        .from(job)
        .where(and(inArray(job.jobKey, keys), inArray(job.status, ["pending", "running"]))),
    )).map((row) => [row.key, row]),
  );
  const words = new Map(
    (yield* q.all(
      q.orm
        .select({ runId: s.runId, name: s.name, reason: s.reason, execution: e.reason })
        .from(s)
        .leftJoin(e, and(eq(e.id, s.executionId), notInArray(e.kind, WORK_KINDS)))
        .where(inArray(s.runId, [...seen])),
    )).map((row) => [JSON.stringify([row.runId, row.name]), row]),
  );
  const steps = new Map<string, Record<string, StatusStep>>(ids.map((id) => [id, {}]));
  for (const row of rows) {
    const said = words.get(JSON.stringify([row.runId, row.name]));
    const held = row.id === null ? undefined : jobs.get(executionJobKey(row.id));
    const until = held?.status === "running" ? held.lockedUntil : null;
    steps.get(row.runId)![row.name] = {
      state: row.state,
      ...(said?.reason ? { reason: said.reason } : {}),
      ...(row.setupSince === null ? {} : { setupSince: row.setupSince }),
      execution:
        row.id === null
          ? null
          : {
              ...{ id: row.id, number: row.number!, state: row.execution! },
              ...{ errors: row.errors!, starts: row.starts!, deadlineAt: row.deadlineAt },
              ...{ setupSince: row.heldSince, createdAt: row.createdAt!, endedAt: row.endedAt },
              reason: said?.execution ?? null,
              lease: until === null ? null : { until, lastSignalAt: until - DEFAULT_LEASE_MS },
              nextAt: held?.status === "pending" ? held.runAt : null,
            },
    };
  }
  return new Map(
    runs.map(({ id, definition }) => [
      id,
      { definition: definition as D, steps: steps.get(id) ?? {} },
    ]),
  );
}
