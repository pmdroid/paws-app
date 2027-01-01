import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { DEFAULT_LEASE_MS, type Checkpoint } from "../core";
import type { Q, Steps } from "./db";
import type { Execution } from "./executions";
import type { FixOutcome, FixReason } from "./fix-records";
import { itemPhaseSourcesSteps, type ItemPhaseSources } from "./item-phase-sources";
import { executionJobKey } from "./jobs";
import { fixTriesSteps, type FixTries } from "./restart";
import { listWaitsSteps, type WaitRecord } from "./wait-record";
import type { WorkflowRunHead, WorkflowStepRow } from "./workflows";

export type StatusItem = Readonly<{
  acceptedHead: string | null;
  checkpoint: Checkpoint["phase"] | null;
  /* Invariant: Whose work it is. Before anybody started it, that is the person who wrote or handed it over. */
  starter: Readonly<{ id: string; name: string | null }> | null;
  /* Invariant: A draft is opened early for CI and doesn't count as the pull request of the work. */
  pull: "draft" | "open" | null;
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
}>;
export type StatusItems = Readonly<{
  phases: ItemPhaseSources;
  items: ReadonlyMap<string, StatusItem>;
}>;

/* Invariant: What the status of many pieces of work needs, in a fixed number of queries. It writes nothing. */
export function* statusItemsSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<StatusItems> {
  const { workItem: i, workStart: w, workspaceUser: u, itemPullRequest: p } = q.t;
  const { question, fixRecord, issueSplit: s } = q.t;
  const ids = [...itemIds];
  const phases = yield* itemPhaseSourcesSteps(q, ids, now);
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ id: i.id, acceptedHead: i.acceptedHead, checkpoint: i.checkpoint },
        ...{ owner: i.ownerUserId, proposedBy: w.proposedBy, draft: p.draft },
      })
      .from(i)
      .leftJoin(w, eq(w.itemId, i.id))
      .leftJoin(p, eq(p.itemId, i.id))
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
  const splits = yield* q.all(
    q.orm
      .select({ itemId: s.itemId })
      .from(s)
      .where(
        and(inArray(s.itemId, ids), inArray(s.status, ["approved", "auto"]), isNull(s.closedAt)),
      ),
  );
  const split = new Set(splits.map(({ itemId }) => itemId));
  const items = rows.map(({ id, acceptedHead, checkpoint, owner, proposedBy, draft }) => {
    const starter = owner ?? proposedBy;
    const item: StatusItem = {
      acceptedHead,
      checkpoint: (checkpoint as Checkpoint | null)?.phase ?? null,
      starter: starter === null ? null : { id: starter, name: names.get(starter) ?? null },
      pull: draft === null ? null : draft ? "draft" : "open",
      waits: waits.get(id) ?? [],
      questions: questions.get(id) ?? [],
      rounds: (rounds.get(id) ?? []) as StatusItem["rounds"],
      tries: tries.get(id) ?? null,
      parts: split.has(id),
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
  "id" | "number" | "state" | "errors" | "starts" | "deadlineAt" | "createdAt" | "endedAt"
> &
  Readonly<{
    reason: string | null;
    /* Invariant: Null when no job has the execution now. */
    lease: Readonly<{ until: number; lastSignalAt: number }> | null;
    /* Invariant: When a parked execution is looked at again. */
    nextAt: number | null;
  }>;
export type StatusStep = Pick<WorkflowStepRow, "state" | "reason"> &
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
      })
      .from(s)
      .leftJoin(e, eq(e.id, s.executionId))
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
        .leftJoin(e, eq(e.id, s.executionId))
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
      execution:
        row.id === null
          ? null
          : {
              ...{ id: row.id, number: row.number!, state: row.execution! },
              ...{ errors: row.errors!, starts: row.starts!, deadlineAt: row.deadlineAt },
              ...{ createdAt: row.createdAt!, endedAt: row.endedAt },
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
