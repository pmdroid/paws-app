import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { issueVmSetupHold } from "./schema-pg/issue-vms";

export type IssueVmSetupHold = typeof issueVmSetupHold.$inferSelect;

export function* getIssueVmSetupHoldSteps(q: Q, itemId: string): Steps<IssueVmSetupHold | null> {
  const table = q.t.issueVmSetupHold;
  const [row] = yield* q.all(q.orm.select().from(table).where(eq(table.itemId, itemId)));
  return row ?? null;
}

export function* saveIssueVmSetupHoldSteps(q: Q, row: IssueVmSetupHold): Steps<void> {
  const table = q.t.issueVmSetupHold;
  const { provider, spec, stage, signature, failure, attempts, failedAt, heldAt } = row;
  const set = { provider, spec, stage, signature, failure, attempts, failedAt, heldAt };
  yield* q.exec(q.orm.insert(table).values(row).onConflictDoUpdate({ target: table.itemId, set }));
}

export function* deleteIssueVmSetupHoldSteps(q: Q, itemId: string): Steps<boolean> {
  const table = q.t.issueVmSetupHold;
  const deleted = yield* q.all(
    q.orm.delete(table).where(eq(table.itemId, itemId)).returning({ itemId: table.itemId }),
  );
  return deleted.length > 0;
}
