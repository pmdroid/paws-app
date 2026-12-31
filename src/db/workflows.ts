import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "../core";
import type { Q, Steps } from "./db";
import { cancelExecutionSteps, cancelTeamExecutionsSteps } from "./executions";
import { lockWorkItemStateSteps } from "./remote-merges";
import type {
  workflowFile,
  workflowRun,
  workflowSource,
  workflowStep,
  workflowTeam,
} from "./schema-pg";
import { auditWorkspaceAccessSteps } from "./workspace";

type RunRow = typeof workflowRun.$inferSelect;
type StepRowOf = typeof workflowStep.$inferSelect;
export type WorkflowSource = typeof workflowSource.$inferSelect;
export type WorkflowFileRow = typeof workflowFile.$inferSelect;
type TeamRow = typeof workflowTeam.$inferSelect;
export type WorkflowMachines = TeamRow["machines"];
export type WorkflowTeam = Pick<TeamRow, "name" | "people" | "repositories">;
/* Invariant: What an admin allowed for the team, and which admin. */
export type WorkflowTeamMachines = Pick<TeamRow, "machines" | "machinesBy">;

export type WorkflowStepRow = {
  state: StepRowOf["state"];
  choice?: string;
  /* Invariant: The newest execution of this step. It knows the errors, the limit and the cost. */
  execution?: string;
  /* Invariant: The last result. It stays readable while the step runs again. */
  gives?: unknown;
  reason?: string;
  /* Invariant: What a person added for the helper with "Plan again". */
  hint?: string;
  /* Invariant: Who started the virtual machine, went on without it or wrote the result. */
  by?: string;
};

export type WorkflowRunState = RunRow["state"];
export type WorkflowRunHead = {
  id: string;
  workspaceId: string;
  workflow: string;
  team: string | null;
  subject: string;
  version: number;
  trigger: string;
  commit: string | null;
  itemId: string | null;
  why: string | null;
  closed: "stopped" | "replaced" | null;
  state: WorkflowRunState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
};
export type WorkflowRunRow<D = unknown> = WorkflowRunHead & {
  definition: D;
  input: unknown;
  content: string;
  steps: Readonly<Record<string, WorkflowStepRow>>;
};

const boxed = (value: unknown) => ({ value: value ?? null });
const unboxed = (value: unknown) => (value as { value?: unknown } | null)?.value;

function mapStep(row: StepRowOf): WorkflowStepRow {
  const { state, choice, executionId, gives, reason, hint, by } = row;
  return {
    state,
    ...(choice === null ? {} : { choice }),
    ...(executionId === null ? {} : { execution: executionId }),
    ...(gives === null ? {} : { gives: unboxed(gives) }),
    ...(reason === null ? {} : { reason }),
    ...(hint === null ? {} : { hint }),
    ...(by === null ? {} : { by }),
  };
}

function* mapRunSteps<D>(q: Q, row: RunRow): Steps<WorkflowRunRow<D>> {
  const { workflowStep: s } = q.t;
  const steps = yield* q.all(q.orm.select().from(s).where(eq(s.runId, row.id)));
  return {
    ...row,
    definition: row.definition as D,
    input: unboxed(row.input),
    steps: Object.fromEntries(steps.map((step) => [step.name, mapStep(step)])),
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
  if (names.length)
    yield* q.exec(
      q.orm.insert(s).values(names.map(([name, step]) => ({ runId: row.id, name, ...step }))),
    );
  return yield* mapRunSteps<D>(q, row);
}

/* Invariant: Called with the lock of the run. It writes only the steps that changed. */
export function* saveWorkflowRunSteps(
  q: Q,
  before: WorkflowRunRow,
  after: Pick<WorkflowRunRow, "steps" | "closed" | "state">,
  now: number,
): Steps<boolean> {
  const { workflowRun: r, workflowStep: s } = q.t;
  let changed = before.closed !== after.closed || before.state !== after.state;
  for (const [name, row] of Object.entries(after.steps)) {
    if (JSON.stringify(row) === JSON.stringify(before.steps[name])) continue;
    changed = true;
    yield* q.exec(
      q.orm
        .update(s)
        .set({
          state: row.state,
          choice: row.choice ?? null,
          executionId: row.execution ?? null,
          gives: row.gives === undefined ? null : boxed(row.gives),
          reason: row.reason ?? null,
          hint: row.hint ?? null,
          by: row.by ?? null,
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
  return true;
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
  now: "running" | "waiting" | "stuck" | "stopped" | "replaced" | "done";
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
  const { definition, input, content: _c, ...head } = columnsOf(q);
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
function columnsOf(q: Q) {
  const { workflowRun: r } = q.t;
  return {
    id: r.id,
    workspaceId: r.workspaceId,
    workflow: r.workflow,
    team: r.team,
    subject: r.subject,
    version: r.version,
    trigger: r.trigger,
    definition: r.definition,
    commit: r.commit,
    input: r.input,
    content: r.content,
    itemId: r.itemId,
    why: r.why,
    closed: r.closed,
    state: r.state,
    revision: r.revision,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    endedAt: r.endedAt,
  };
}

export function* workflowSourceSteps(q: Q, workspaceId: string): Steps<WorkflowSource | null> {
  const { workflowSource: s } = q.t;
  return (yield* q.one(q.orm.select().from(s).where(eq(s.workspaceId, workspaceId)))) ?? null;
}
/* Invariant: The lock of everything that changes the files of a workspace. */
export function* lockWorkflowSourceSteps(q: Q, workspaceId: string): Steps<WorkflowSource | null> {
  const { workflowSource: s } = q.t;
  const source = q.orm.select().from(s).where(eq(s.workspaceId, workspaceId));
  return (yield* q.one(source.for("update"))) ?? null;
}
export function* workspacesWithWorkflowsSteps(q: Q): Steps<string[]> {
  const { workflowFile: f } = q.t;
  const rows = yield* q.all(q.orm.selectDistinct({ id: f.workspaceId }).from(f));
  return rows.map(({ id }) => id);
}
export function* workflowSourcesSteps(q: Q): Steps<WorkflowSource[]> {
  return yield* q.all(q.orm.select().from(q.t.workflowSource));
}

/* Why: Another repository has other files, so none of the old ones stays. Runs keep their own copy. */
export function* saveWorkflowSourceSteps(
  q: Q,
  workspaceId: string,
  repository: string | null,
): Steps<void> {
  const { workflowSource: s, workflowFile: f } = q.t;
  const held = yield* lockWorkflowSourceSteps(q, workspaceId);
  if ((held?.repository ?? null) === repository) return;
  yield* q.exec(q.orm.delete(f).where(eq(f.workspaceId, workspaceId)));
  if (repository === null) {
    yield* q.exec(q.orm.delete(s).where(eq(s.workspaceId, workspaceId)));
    return;
  }
  const fresh = { repository, commit: null, readAt: null, problem: null };
  yield* q.exec(
    q.orm
      .insert(s)
      .values({ workspaceId, ...fresh })
      .onConflictDoUpdate({ target: s.workspaceId, set: fresh }),
  );
}

/* Invariant: Called with the lock of the source. */
export function* saveWorkflowReadSteps(
  q: Q,
  workspaceId: string,
  read: Pick<WorkflowSource, "commit" | "readAt" | "problem">,
): Steps<void> {
  const { workflowSource: s } = q.t;
  yield* q.exec(q.orm.update(s).set(read).where(eq(s.workspaceId, workspaceId)));
}

/* Invariant: Called with the lock of the source. These are all the files that it has now. */
export function* saveWorkflowFilesSteps(
  q: Q,
  workspaceId: string,
  files: readonly Omit<WorkflowFileRow, "workspaceId" | "createdAt">[],
  now: number,
): Steps<void> {
  const { workflowFile: f } = q.t;
  const names = files.map(({ workflow }) => workflow);
  yield* q.exec(
    q.orm
      .delete(f)
      .where(
        and(
          eq(f.workspaceId, workspaceId),
          names.length ? notInArray(f.workflow, names) : undefined,
        ),
      ),
  );
  for (const file of files)
    yield* q.exec(
      q.orm
        .insert(f)
        .values({ workspaceId, ...file, createdAt: now })
        .onConflictDoUpdate({ target: [f.workspaceId, f.workflow], set: { ...file } }),
    );
}

export function* workflowFilesSteps(q: Q, workspaceId: string): Steps<WorkflowFileRow[]> {
  const { workflowFile: f } = q.t;
  return yield* q.all(
    q.orm.select().from(f).where(eq(f.workspaceId, workspaceId)).orderBy(asc(f.workflow)),
  );
}

export function* workflowTeamsSteps(
  q: Q,
  workspaceId: string,
): Steps<(WorkflowTeam & WorkflowTeamMachines)[]> {
  const { workflowTeam: t } = q.t;
  return yield* q.all(
    q.orm
      .select({
        name: t.name,
        people: t.people,
        repositories: t.repositories,
        machines: t.machines,
        machinesBy: t.machinesBy,
      })
      .from(t)
      .where(eq(t.workspaceId, workspaceId))
      .orderBy(asc(t.name)),
  );
}
export function* saveWorkflowTeamSteps(q: Q, workspaceId: string, team: WorkflowTeam): Steps<void> {
  const { workflowTeam: t } = q.t;
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ workspaceId, ...team })
      .onConflictDoUpdate({ target: [t.workspaceId, t.name], set: team }),
  );
}
/* Security: The caller checks that this person is an admin. False when the team doesn't exist. */
export function* setWorkflowTeamMachinesSteps(
  q: Q,
  input: { workspaceId: string; name: string; machines: WorkflowMachines; by: string; now: number },
): Steps<boolean> {
  const { workflowTeam: t } = q.t;
  const { workspaceId, name, machines, by, now } = input;
  const saved = yield* q.one(
    q.orm
      .update(t)
      .set({ machines, machinesBy: by })
      .where(and(eq(t.workspaceId, workspaceId), eq(t.name, name)))
      .returning({ name: t.name }),
  );
  if (!saved) return false;
  if (machines === "off") yield* stopLooksSteps(q, workspaceId, name, now);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId: by,
    action: "settings.workflow-machines",
    subject: `${name}: ${machines}`,
    now,
  });
  return true;
}
/* Security: A run without a team, or whose team is gone, may use no machine. */
export function* workflowTeamMachinesSteps(
  q: Q,
  workspaceId: string,
  team: string | null,
): Steps<WorkflowTeamMachines & Pick<WorkflowTeam, "repositories">> {
  const { workflowTeam: t } = q.t;
  const row =
    team !== null &&
    (yield* q.one(
      q.orm
        .select({
          machines: t.machines,
          machinesBy: t.machinesBy,
          repositories: t.repositories,
        })
        .from(t)
        .where(and(eq(t.workspaceId, workspaceId), eq(t.name, team))),
    ));
  return row || { machines: "off", machinesBy: null, repositories: [] };
}
export function* removeWorkflowTeamSteps(
  q: Q,
  workspaceId: string,
  name: string,
  now: number,
): Steps<void> {
  const { workflowTeam: t } = q.t;
  yield* q.exec(q.orm.delete(t).where(and(eq(t.workspaceId, workspaceId), eq(t.name, name))));
  yield* stopLooksSteps(q, workspaceId, name, now);
}
/* Invariant: No machine goes on for a team that may use none. */
const stopLooksSteps = (q: Q, workspaceId: string, team: string, now: number) =>
  cancelTeamExecutionsSteps(
    q,
    { workspaceId, team, kind: "look" },
    "An admin switched virtual machines off for this team.",
    now,
  );

const fullName = (q: Q) => {
  const { workItemRepository: p } = q.t;
  return sql<string>`lower(${p.owner} || '/' || ${p.repo})`;
};
/* Security: The same as `ownerWorkspaceSteps`: the workspace that started the work, or else one of its owner. */
const workspaceWork = (q: Q, workspaceId: string) => {
  const { workItem: w, workStart: s, workspaceMember: m } = q.t;
  const started = q.orm.select({ one: s.itemId }).from(s).where(eq(s.itemId, w.id));
  const here = q.orm
    .select({ one: s.itemId })
    .from(s)
    .where(and(eq(s.itemId, w.id), eq(s.workspaceId, workspaceId)));
  const member = q.orm
    .select({ one: m.userId })
    .from(m)
    .where(and(eq(m.userId, w.ownerUserId), eq(m.workspaceId, workspaceId)));
  return or(exists(here), and(notExists(started), exists(member)));
};
const lower = (names: readonly string[]) => names.map((name) => name.toLowerCase());
export type Counted = { title: string; group: string | null; count: number };

/* Invariant: Only finished checks count, and reviews aren't checks. */
export function* failedCheckCountsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; from: number; to: number },
): Steps<Counted[]> {
  if (!of.repositories.length) return [];
  const { closeoutStep: s, closeoutProgress: c, workItem: w, workItemRepository: p } = q.t;
  return yield* q.all(
    q.orm
      .select({ title: s.stepId, group: w.teamName, count: count() })
      .from(s)
      .innerJoin(c, eq(c.id, s.progressId))
      .innerJoin(w, eq(w.id, c.itemId))
      .innerJoin(p, eq(p.itemId, w.id))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(fullName(q), lower(of.repositories)),
          inArray(s.state, ["failed", "exhausted"]),
          sql`${s.kind} <> 'review'`,
          gte(s.finishedAt, of.from),
          lt(s.finishedAt, of.to),
        ),
      )
      .groupBy(s.stepId, w.teamName)
      .orderBy(desc(count()), asc(s.stepId))
      .limit(100),
  );
}

export function* reviewFindingCountsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; from: number; to: number },
): Steps<Counted[]> {
  if (!of.repositories.length) return [];
  const { reviewFinding: f, reviewFindingItem: i, workItem: w } = q.t;
  return yield* q.all(
    q.orm
      .select({ title: f.bugClass, group: w.teamName, count: count() })
      .from(i)
      .innerJoin(f, eq(f.id, i.findingId))
      .innerJoin(w, eq(w.id, i.itemId))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(sql`lower(${f.repository})`, lower(of.repositories)),
          gte(i.seenAt, of.from),
          lt(i.seenAt, of.to),
        ),
      )
      .groupBy(f.bugClass, w.teamName)
      .orderBy(desc(count()), asc(f.bugClass))
      .limit(100),
  );
}

export type FoundWork = { id: string; title: string; url: string | null; group: string | null };
/* Why: A few rare words of the text have to stand in the title. That is enough to show a person what may be the same. */
export function* findWorkByWordsSteps(
  q: Q,
  of: { workspaceId: string; repositories: readonly string[]; words: readonly string[] },
): Steps<FoundWork[]> {
  if (!of.repositories.length || !of.words.length) return [];
  const { workItem: w, workItemRepository: p } = q.t;
  const hits = sql<number>`(${sql.join(
    of.words.map((word) => sql`(position(${word} in lower(${w.title})) > 0)::int`),
    sql` + `,
  )})`;
  return yield* q.all(
    q.orm
      .select({ id: w.id, title: w.title, url: w.issueUrl, group: w.teamName })
      .from(w)
      .innerJoin(p, eq(p.itemId, w.id))
      .where(
        and(
          workspaceWork(q, of.workspaceId),
          inArray(fullName(q), lower(of.repositories)),
          sql`${hits} >= ${Math.min(2, of.words.length)}`,
        ),
      )
      .orderBy(desc(hits), desc(w.createdAt))
      .limit(10),
  );
}
