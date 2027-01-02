import { storedRow } from "./stored-row";
import {
  and,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { ulid, workStepOf, type StepsOfWork, type WorkflowRunShownState } from "../core";
import type { Q, Steps } from "./db";
import { cancelExecutionSteps } from "./executions";
import { lockWorkItemStateSteps } from "./remote-merges";
import { type workflowRun, workflowStep } from "./schema-pg";
import { endSessionWithRunSteps } from "./session-end";

type RunRow = typeof workflowRun.$inferSelect;
type StepRowOf = typeof workflowStep.$inferSelect;

export type WorkflowStepRow = {
  state: StepRowOf["state"];
  choice?: string;
  /* Invariant: The newest execution that the step itself asked for: a plugin's, or the one that reads what was merged. It knows
   * the errors, the limit and the cost. */
  execution?: string;
  /* Invariant: The newest execution of the work at one of its four steps: the turn, a check or review, the pull request or the
   * merge. The step takes no result from it, because the work itself says when that step is over. */
  work?: string;
  /* Invariant: The last result. It stays readable while the step runs again. */
  gives?: unknown;
  reason?: string;
  /* Invariant: What a person added for the helper with "Plan again". */
  hint?: string;
  /* Invariant: Who started the virtual machine, went on without it or wrote the result. */
  by?: string;
  /* Invariant: Since when a ready step waits for an admin to set up its plugin. */
  setupSince?: number;
  /* Invariant: The step runs, and what ran there was lost. Paws goes on with it soon. */
  interrupted?: true;
};

export type WorkflowRunHead = Omit<RunRow, "definition" | "input" | "content">;
export type WorkflowRunRow<D = unknown> = WorkflowRunHead & {
  definition: D;
  input: unknown;
  content: string;
  /* Invariant: The agent has begun with the work of this run. Only work that waits has a saved start without a time. */
  started: boolean;
  steps: Readonly<Record<string, WorkflowStepRow>>;
};

const boxed = (value: unknown) => ({ value: value ?? null });
const unboxed = (value: unknown) => (value as { value?: unknown } | null)?.value;

/* Invariant: The kinds of executions that do the work of an item. A workflow never asks for one of them. */
export const WORK_KINDS = ["runner", "pull-request", "merge"];

function mapStep(row: StepRowOf, kind: string | null): WorkflowStepRow {
  storedRow(workflowStep, row, `${row.runId} ${row.name}`);
  const { state, choice, executionId, gives, reason, hint, by, setupSince, interrupted } = row;
  const own = kind !== null && WORK_KINDS.includes(kind) ? "work" : "execution";
  return {
    state,
    ...(choice === null ? {} : { choice }),
    ...(executionId === null ? {} : { [own]: executionId }),
    ...(gives === null ? {} : { gives: unboxed(gives) }),
    ...(reason === null ? {} : { reason }),
    ...(hint === null ? {} : { hint }),
    ...(by === null ? {} : { by }),
    ...(setupSince === null ? {} : { setupSince }),
    ...(interrupted ? { interrupted } : {}),
  };
}

function* mapRunSteps<D>(q: Q, row: RunRow): Steps<WorkflowRunRow<D>> {
  const { workflowRun: r, workflowStep: s, workStart: w, execution: e } = q.t;
  const steps = yield* q.all(
    q.orm
      .select({ step: s, kind: e.kind })
      .from(s)
      .leftJoin(e, eq(e.id, s.executionId))
      .where(eq(s.runId, row.id)),
  );
  const waiting =
    row.itemId === null ||
    (yield* q.one(
      q.orm
        .select({ at: w.startedAt })
        .from(w)
        .where(and(eq(w.itemId, row.itemId), isNull(w.startedAt))),
    ));
  return {
    ...storedRow(r, row, row.id),
    definition: row.definition as D,
    input: unboxed(row.input),
    started: !waiting,
    steps: Object.fromEntries(steps.map(({ step, kind }) => [step.name, mapStep(step, kind)])),
  };
}

export function* workflowRunSteps<D>(q: Q, id: string): Steps<WorkflowRunRow<D> | null> {
  const { workflowRun: r } = q.t;
  const row = yield* q.one(q.orm.select().from(r).where(eq(r.id, id)));
  return row ? yield* mapRunSteps<D>(q, row) : null;
}

/* Invariant: The first lock of everything that changes a run. A run of an issue follows its item and also starts it, so the
 * order everywhere is the work item, then its run, then the executions of the run.
 */
export function* lockWorkflowRunSteps<D>(q: Q, id: string): Steps<WorkflowRunRow<D> | null> {
  const { workflowRun: r } = q.t;
  const of = yield* q.one(q.orm.select({ itemId: r.itemId }).from(r).where(eq(r.id, id)));
  if (of?.itemId) yield* lockWorkItemStateSteps(q, of.itemId);
  const row = yield* q.one(q.orm.select().from(r).where(eq(r.id, id)).for("update"));
  return row ? yield* mapRunSteps<D>(q, row) : null;
}

export function* lockNewestWorkflowRunSteps<D>(
  q: Q,
  of: { workspaceId: string; workflow: string; subject: string },
): Steps<WorkflowRunRow<D> | null> {
  const { workflowRun: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(r)
      .where(
        and(
          eq(r.workspaceId, of.workspaceId),
          eq(r.workflow, of.workflow),
          eq(r.subject, of.subject),
        ),
      )
      .orderBy(desc(r.version))
      .limit(1)
      .for("update"),
  );
  return row ? yield* mapRunSteps<D>(q, row) : null;
}

export type NewWorkflowRun = Pick<
  WorkflowRunRow,
  | "workspaceId"
  | "workflow"
  | "team"
  | "subject"
  | "version"
  | "trigger"
  | "definition"
  | "commit"
  | "input"
  | "content"
  | "itemId"
  | "why"
>;

/* Invariant: Null when another control plane was first with this version. */
export function* addWorkflowRunSteps<D>(
  q: Q,
  input: NewWorkflowRun,
  steps: Readonly<Record<string, Pick<WorkflowStepRow, "state" | "by">>>,
  now: number,
): Steps<WorkflowRunRow<D> | null> {
  const { workflowRun: r, workflowStep: s } = q.t;
  const row = yield* q.one(
    q.orm
      .insert(r)
      .values({
        ...input,
        definition: input.definition ?? {},
        input: boxed(input.input),
        id: ulid(now),
        state: "running",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: [r.workspaceId, r.workflow, r.subject, r.version] })
      .returning(),
  );
  if (!row) return null;
  const names = Object.entries(steps);
  const uses = (input.definition as Partial<StepsOfWork> | undefined)?.steps;
  if (names.length)
    yield* q.exec(
      q.orm.insert(s).values(
        names.map(([name, step]) => ({
          ...{ runId: row.id, name, ...step },
          workStep: workStepOf(uses?.[name]?.use),
        })),
      ),
    );
  return yield* mapRunSteps<D>(q, row);
}

/* Invariant: Called with the lock of the run. It writes only the steps that changed, and nothing of a run that is over. */
export function* saveWorkflowRunSteps(
  q: Q,
  before: WorkflowRunRow,
  after: Pick<WorkflowRunRow, "steps" | "closed" | "state">,
  now: number,
): Steps<boolean> {
  const { workflowRun: r, workflowStep: s } = q.t;
  const over = before.closed ?? (before.endedAt === null ? null : before.state);
  const refuse = (what: string) => {
    throw new Error(`Workflow run ${before.id} is ${over}, so ${what}.`);
  };
  let changed = before.closed !== after.closed || before.state !== after.state;
  if (changed && over !== null) refuse(`it can't become ${after.closed ?? after.state}`);
  for (const [name, row] of Object.entries(after.steps)) {
    const was = before.steps[name];
    if (Bun.deepEquals({ ...row, work: null }, { ...was, work: null })) continue;
    if (over !== null) refuse(`its step ${name} can't change from ${was?.state} to ${row.state}`);
    changed = true;
    yield* q.exec(
      q.orm
        .update(s)
        .set({
          state: row.state,
          choice: row.choice ?? null,
          // Why: Whoever starts work at the step links that one itself, and a save may not know it yet.
          ...(row.execution === was?.execution ? {} : { executionId: row.execution ?? null }),
          gives: row.gives === undefined ? null : boxed(row.gives),
          reason: row.reason ?? null,
          hint: row.hint ?? null,
          by: row.by ?? null,
          setupSince: row.setupSince ?? null,
          interrupted: row.interrupted ?? false,
        })
        .where(and(eq(s.runId, before.id), eq(s.name, name))),
    );
  }
  if (!changed) return false;
  const ended = after.closed !== null || after.state === "done";
  yield* q.exec(
    q.orm
      .update(r)
      .set({
        closed: after.closed,
        state: after.state,
        revision: before.revision + 1,
        updatedAt: now,
        endedAt: ended ? (before.endedAt ?? now) : null,
      })
      .where(eq(r.id, before.id)),
  );
  if (ended && before.itemId !== null)
    yield* endSessionWithRunSteps(q, before.itemId, after.closed, now);
  return true;
}

/* Invariant: The steps of open runs that could start and didn't: for want of a place, or of their plugin. */
export function* readyWorkflowStepsSteps(
  q: Q,
  workspaceId?: string,
): Steps<{ workspaceId: string; run: string; use: string; held: boolean }[]> {
  const { workflowRun: r, workflowStep: s } = q.t;
  return yield* q.all(
    q.orm
      .select({
        ...{ workspaceId: r.workspaceId, run: r.id },
        use: sql<string>`${r.definition}->'steps'->${s.name}->>'use'`,
        held: sql<boolean>`${isNotNull(s.setupSince)}`,
      })
      .from(s)
      .innerJoin(r, eq(r.id, s.runId))
      .where(
        and(
          ...[sql`${s.state} = 'ready'`, isNull(r.endedAt)],
          workspaceId === undefined ? undefined : eq(r.workspaceId, workspaceId),
        ),
      )
      .orderBy(r.id),
  );
}

/* Invariant: Called with the lock of the run. Nothing of it goes on. */
export function* endWorkflowRunSteps(
  q: Q,
  run: WorkflowRunRow,
  closed: "stopped" | "replaced",
  reason: string,
  now: number,
): Steps<void> {
  for (const { execution, state } of Object.values(run.steps))
    if (execution && state === "running") yield* cancelExecutionSteps(q, execution, reason, now);
  yield* saveWorkflowRunSteps(q, run, { ...run, closed, state: closed }, now);
}

export type WorkflowRunFilter = {
  workspaceId: string;
  /* Security: The teams that the person may see, or null for an admin. */
  teams: readonly string[] | null;
  /* Security: Also the runs of issues that belong to no team. The caller then checks each issue for this person. */
  issues?: boolean;
  id?: string;
  team?: string;
  workflow?: string;
  state?: WorkflowRunLine["now"];
  after?: Pick<WorkflowRunLine, "id" | "waits">;
  limit: number;
};
export type WorkflowRunLine = WorkflowRunHead & {
  /* Invariant: What the run is about, or the title of the workflow when what came has no title. */
  title: string;
  workflowTitle: string;
  now: WorkflowRunShownState;
  /* Invariant: A person has to decide, allow a virtual machine or look at a failure. */
  waits: boolean;
};

function shownRuns(q: Q, filter: Omit<WorkflowRunFilter, "after" | "limit">) {
  const { workflowRun: r, workflowStep: s } = q.t;
  const optional = sql`coalesce(${r.definition}->'steps'->${s.name}->>'optional', 'false') = 'true'`;
  const step = q.orm
    .select({ one: s.name })
    .from(s)
    .where(
      and(
        eq(s.runId, r.id),
        or(
          inArray(s.state, ["asking", "unclear"]),
          and(eq(s.state, "failed"), sql`not (${optional})`),
        ),
      ),
    );
  const waits = sql<boolean>`(${isNull(r.endedAt)} and ${exists(step)})`;
  const now = sql<WorkflowRunLine["now"]>`case
    when ${r.state} = 'stopped' and ${r.closed} is null then 'stuck' else ${r.state} end`;
  const { workspaceId, teams, issues, id, team, workflow, state } = filter;
  const ofIssues = issues && and(isNull(r.team), isNotNull(r.itemId));
  const where = and(
    eq(r.workspaceId, workspaceId),
    teams ? or(inArray(r.team, [...teams]), ofIssues || undefined) : undefined,
    id ? eq(r.id, id) : undefined,
    team ? eq(r.team, team) : undefined,
    workflow ? eq(r.workflow, workflow) : undefined,
    state ? sql`${now} = ${state}` : undefined,
  );
  return { waits, now, where };
}

/* Invariant: What waits for a person comes first, and then the newest. */
export function* workflowRunHeadsSteps(
  q: Q,
  { after, limit, ...filter }: WorkflowRunFilter,
): Steps<WorkflowRunLine[]> {
  const { workflowRun: r } = q.t;
  if (filter.teams && !filter.teams.length && !filter.issues) return [];
  const { definition, input, content: _c, ...head } = getTableColumns(r);
  const { waits, now, where } = shownRuns(q, filter);
  const workflowTitle = sql<string>`coalesce(${definition}->>'title', ${r.workflow})`;
  const title = sql<string>`coalesce(${input}->'value'->>'title', ${workflowTitle})`;
  const further =
    after &&
    (after.waits
      ? sql`(not ${waits} or ${lt(r.id, after.id)})`
      : sql`(not ${waits} and ${lt(r.id, after.id)})`);
  return yield* q.all(
    q.orm
      .select({ ...head, title, workflowTitle, waits, now })
      .from(r)
      .where(and(where, further))
      .orderBy(desc(waits), desc(r.id))
      .limit(limit),
  );
}
export function* waitingWorkflowRunsSteps(
  q: Q,
  filter: Pick<WorkflowRunFilter, "workspaceId" | "teams">,
): Steps<number> {
  if (filter.teams && !filter.teams.length) return 0;
  const { waits, where } = shownRuns(q, filter);
  const row = yield* q.one(
    q.orm.select({ count: count() }).from(q.t.workflowRun).where(and(where, waits)),
  );
  return row?.count ?? 0;
}
export function* nextWorkflowRunSteps(
  q: Q,
  run: Pick<WorkflowRunHead, "workspaceId" | "workflow" | "subject" | "version">,
): Steps<string | null> {
  const { workflowRun: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: r.id })
      .from(r)
      .where(
        and(
          eq(r.workspaceId, run.workspaceId),
          eq(r.workflow, run.workflow),
          eq(r.subject, run.subject),
          eq(r.version, run.version + 1),
        ),
      ),
  );
  return row?.id ?? null;
}
