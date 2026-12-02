import { and, eq } from "drizzle-orm";
import type { Q } from "./db";
import type { issueVmOversize } from "./schema-pg/issue-vms";

export function* listIssueVmOversizeSteps(q: Q, workspaceId: string, repository?: string) {
  const table = q.t.issueVmOversize;
  const scoped = eq(table.workspaceId, workspaceId);
  const where = repository === undefined ? scoped : and(scoped, eq(table.repository, repository));
  return yield* q.all(q.orm.select().from(table).where(where));
}

export function* upsertIssueVmOversizeSteps(q: Q, row: typeof issueVmOversize.$inferInsert) {
  const table = q.t.issueVmOversize;
  const { vcpus, memoryGb, diskGb, largest } = row;
  yield* q.exec(
    q.orm
      .insert(table)
      .values(row)
      .onConflictDoUpdate({
        target: [table.workspaceId, table.repository],
        set: { vcpus, memoryGb, diskGb, largest },
      }),
  );
}

export function* deleteIssueVmOversizeSteps(q: Q, workspaceId: string, repository: string) {
  const table = q.t.issueVmOversize;
  yield* q.exec(
    q.orm
      .delete(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.repository, repository))),
  );
}
