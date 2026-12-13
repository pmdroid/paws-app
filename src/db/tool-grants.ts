import { and, desc, eq, lt } from "drizzle-orm";
import type { Q } from "./db";
import type { toolGrant, toolGrantAudit } from "./schema-pg";

export type ToolGrantRow = typeof toolGrant.$inferSelect;
export type ToolGrantAuditRow = typeof toolGrantAudit.$inferSelect;

export function* insertToolGrantSteps(q: Q, row: ToolGrantRow) {
  const { toolGrant: grant } = q.t;
  const rows = yield* q.all(
    q.orm.insert(grant).values(row).onConflictDoNothing().returning({ id: grant.id }),
  );
  return rows.length > 0;
}

export function* deleteToolGrantSteps(q: Q, workspaceId: string, id: string) {
  const { toolGrant: grant } = q.t;
  const rows = yield* q.all(
    q.orm
      .delete(grant)
      .where(and(eq(grant.workspaceId, workspaceId), eq(grant.id, id)))
      .returning({ id: grant.id }),
  );
  return rows.length > 0;
}

export function* toolGrantsSteps(q: Q, workspaceId: string) {
  const { toolGrant: grant } = q.t;
  return yield* q.all(
    q.orm.select().from(grant).where(eq(grant.workspaceId, workspaceId)).orderBy(grant.id),
  );
}

/** Appends one decision and drops the workspace's decisions older than `keepSince`. */
export function* insertToolGrantAuditSteps(q: Q, row: ToolGrantAuditRow, keepSince: number) {
  const { toolGrantAudit: audit } = q.t;
  yield* q.exec(
    q.orm
      .delete(audit)
      .where(and(eq(audit.workspaceId, row.workspaceId), lt(audit.createdAt, keepSince))),
  );
  yield* q.exec(q.orm.insert(audit).values(row));
}

export function* toolGrantAuditSteps(q: Q, workspaceId: string, limit: number) {
  const { toolGrantAudit: audit } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(audit)
      .where(eq(audit.workspaceId, workspaceId))
      .orderBy(desc(audit.createdAt), desc(audit.id))
      .limit(limit),
  );
}
