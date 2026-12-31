import { and, asc, eq, notInArray } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { cancelTeamExecutionsSteps } from "./executions";
import type { workflowFile, workflowSource, workflowTeam } from "./schema-pg";
import { auditWorkspaceAccessSteps } from "./workspace";

export type WorkflowSource = typeof workflowSource.$inferSelect;
export type WorkflowFileRow = typeof workflowFile.$inferSelect;
type TeamRow = typeof workflowTeam.$inferSelect;
export type WorkflowMachines = TeamRow["machines"];
export type WorkflowTeam = Pick<TeamRow, "name" | "people" | "repositories">;
/* Invariant: What an admin allowed for the team, and which admin. */
export type WorkflowTeamMachines = Pick<TeamRow, "machines" | "machinesBy">;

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
