import { and, asc, eq } from "drizzle-orm";
import type { TaskMode } from "../core";
import type { Q, Steps } from "./db";
import { workTemplate } from "./schema-pg";

export type WorkTemplateFields = {
  name: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
};

/** One saved New work template, owned by one person in one workspace. */
export type WorkTemplateRecord = WorkTemplateFields & {
  id: string;
  workspaceId: string;
  userId: string;
  createdAt: number;
  updatedAt: number;
};

const owned = (table: typeof workTemplate, workspaceId: string, userId: string, id: string) =>
  and(eq(table.id, id), eq(table.workspaceId, workspaceId), eq(table.userId, userId));

/** Hold membership steady until the private template operation commits. */
export function* lockWorkTemplateMemberSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<void> {
  const { workspaceMember: member } = q.t;
  yield* q.one(
    q.orm
      .select({ userId: member.userId })
      .from(member)
      .where(and(eq(member.workspaceId, workspaceId), eq(member.userId, userId)))
      .for("share"),
  );
}

export function* workTemplatesForUserSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<WorkTemplateRecord[]> {
  const { workTemplate: table } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.userId, userId)))
      .orderBy(asc(table.createdAt), asc(table.id)),
  );
  return rows.map((row) => ({ ...row, mode: row.mode as TaskMode }));
}

export function* workTemplateExistsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  id: string,
): Steps<boolean> {
  const { workTemplate: table } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: table.id })
      .from(table)
      .where(owned(table, workspaceId, userId, id)),
  );
  return row !== undefined;
}

export function* insertWorkTemplateSteps(
  q: Q,
  input: WorkTemplateFields & { id: string; workspaceId: string; userId: string; now: number },
): Steps<WorkTemplateRecord> {
  const { id, workspaceId, userId, now, ...fields } = input;
  const values = { id, workspaceId, userId, ...fields, createdAt: now, updatedAt: now };
  yield* q.exec(q.orm.insert(q.t.workTemplate).values(values));
  return values;
}

export function* updateWorkTemplateSteps(
  q: Q,
  input: WorkTemplateFields & { id: string; workspaceId: string; userId: string; now: number },
): Steps<WorkTemplateRecord | null> {
  const { workTemplate: table } = q.t;
  const { id, workspaceId, userId, now, ...fields } = input;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({ ...fields, updatedAt: now })
      .where(owned(table, workspaceId, userId, id))
      .returning(),
  );
  return rows[0] ? { ...rows[0], mode: rows[0].mode as TaskMode } : null;
}

export function* deleteWorkTemplateSteps(
  q: Q,
  input: { id: string; workspaceId: string; userId: string },
): Steps<boolean> {
  const { workTemplate: table } = q.t;
  const removed = yield* q.all(
    q.orm
      .delete(table)
      .where(owned(table, input.workspaceId, input.userId, input.id))
      .returning({ id: table.id }),
  );
  return removed.length > 0;
}
