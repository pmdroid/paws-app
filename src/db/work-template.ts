import { and, asc, eq } from "drizzle-orm";
import type { TaskMode } from "../core";
import type { Q, Steps } from "./db";
import { workTemplate } from "./schema-pg";

/** One saved New work template, always owned by one person in one workspace. */
export type WorkTemplateRecord = {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
  createdAt: number;
  updatedAt: number;
};

export type WorkTemplateFields = {
  name: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
};

function templateRecordOf(row: typeof workTemplate.$inferSelect): WorkTemplateRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    name: row.name,
    title: row.title,
    brief: row.brief,
    acceptanceCriteria: row.acceptanceCriteria,
    repository: row.repository,
    mode: row.mode as TaskMode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The templates a person saved in a workspace, oldest first. */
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
  return rows.map(templateRecordOf);
}

export function* workTemplateSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  id: string,
): Steps<WorkTemplateRecord | null> {
  const { workTemplate: table } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId), eq(table.userId, userId))),
  );
  return row ? templateRecordOf(row) : null;
}

export function* insertWorkTemplateSteps(
  q: Q,
  input: WorkTemplateFields & {
    id: string;
    workspaceId: string;
    userId: string;
    now: number;
  },
): Steps<WorkTemplateRecord> {
  const { workTemplate: table } = q.t;
  yield* q.exec(
    q.orm.insert(table).values({
      id: input.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      name: input.name,
      title: input.title,
      brief: input.brief,
      acceptanceCriteria: input.acceptanceCriteria,
      repository: input.repository,
      mode: input.mode,
      createdAt: input.now,
      updatedAt: input.now,
    }),
  );
  return (yield* workTemplateSteps(q, input.workspaceId, input.userId, input.id))!;
}

/** Update one of the caller's own templates; null when it does not exist or belongs to someone else. */
export function* updateWorkTemplateSteps(
  q: Q,
  input: WorkTemplateFields & {
    id: string;
    workspaceId: string;
    userId: string;
    now: number;
  },
): Steps<WorkTemplateRecord | null> {
  const { workTemplate: table } = q.t;
  const changed = yield* q.all(
    q.orm
      .update(table)
      .set({
        name: input.name,
        title: input.title,
        brief: input.brief,
        acceptanceCriteria: input.acceptanceCriteria,
        repository: input.repository,
        mode: input.mode,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(table.id, input.id),
          eq(table.workspaceId, input.workspaceId),
          eq(table.userId, input.userId),
        ),
      )
      .returning({ id: table.id }),
  );
  if (changed.length === 0) return null;
  return yield* workTemplateSteps(q, input.workspaceId, input.userId, input.id);
}

/** Delete one of the caller's own templates; false when it was not there for this caller. */
export function* deleteWorkTemplateSteps(
  q: Q,
  input: { id: string; workspaceId: string; userId: string },
): Steps<boolean> {
  const { workTemplate: table } = q.t;
  const removed = yield* q.all(
    q.orm
      .delete(table)
      .where(
        and(
          eq(table.id, input.id),
          eq(table.workspaceId, input.workspaceId),
          eq(table.userId, input.userId),
        ),
      )
      .returning({ id: table.id }),
  );
  return removed.length > 0;
}
