import { and, eq, gt } from "drizzle-orm";
import type { Q } from "./db";
import type { issueVmProviderHold } from "./schema-pg/issue-vms";

export function* activeIssueVmProviderHoldsSteps(q: Q, workspaceId: string, now: number) {
  const table = q.t.issueVmProviderHold;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), gt(table.until, now))),
  );
}

export function* holdIssueVmProviderSteps(q: Q, row: typeof issueVmProviderHold.$inferInsert) {
  const table = q.t.issueVmProviderHold;
  const { status, message, since, until } = row;
  yield* q.exec(
    q.orm
      .insert(table)
      .values(row)
      .onConflictDoUpdate({
        target: [table.workspaceId, table.provider],
        set: { status, message, since, until },
      }),
  );
}

export const ISSUE_VM_TAILNET_HOLD_STATUS = 0;

export function* releaseTailnetIssueVmHoldsSteps(q: Q) {
  const table = q.t.issueVmProviderHold;
  yield* q.exec(q.orm.delete(table).where(eq(table.status, ISSUE_VM_TAILNET_HOLD_STATUS)));
}
