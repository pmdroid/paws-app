import { and, eq, isNull } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { ownerWorkspaceSteps } from "./item-workspace";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { readSettingSteps, updateSettingSteps } from "./settings";
import { auditWorkspaceAccessSteps } from "./workspace";

/* Invariant: "member" is the account of the person who asked for the work, "workspace" the workspace's own API key. */
export type WorkPayer = "member" | "workspace";

const key = (workspaceId: string) => `work-payer:${workspaceId}`;

export function* workspacePayerSteps(q: Q, workspaceId: string) {
  const stored = yield* readSettingSteps(q, key(workspaceId));
  return (stored === "workspace" ? "workspace" : "member") satisfies WorkPayer;
}

export function* workPayerSteps(q: Q, workspaceId: string, itemId?: string) {
  const w = q.t.workItem;
  const item = itemId
    ? yield* q.one(q.orm.select({ paidBy: w.paidBy }).from(w).where(eq(w.id, itemId)))
    : undefined;
  return item?.paidBy ?? (yield* workspacePayerSteps(q, workspaceId));
}

/* Why: The payer is fixed when Paws first asks for the item's VM, because that VM gets only the payer's accounts. A later change of the setting applies to work that has no VM yet, and to started work once its payer's account can't pay (`followWorkspacePayerSteps`). */
export function* fixWorkPayerSteps(q: Q, workspaceId: string, itemId: string) {
  const w = q.t.workItem;
  const paidBy = yield* workPayerSteps(q, workspaceId, itemId);
  yield* q.exec(
    q.orm
      .update(w)
      .set({ paidBy })
      .where(and(eq(w.id, itemId), isNull(w.paidBy))),
  );
  return paidBy;
}

/* Invariant: Nobody pressed Start work for the VM of an execution, so the workspace pays for it. */
export function* runnerPayerSteps(q: Q, runnerId: string): Steps<WorkPayer> {
  const { issueVm: v, workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ paidBy: w.paidBy, executionId: v.executionId })
      .from(v)
      .leftJoin(w, eq(w.id, v.itemId))
      .where(eq(v.runnerId, runnerId)),
  );
  if (row?.executionId) return "workspace";
  return row?.paidBy ?? "member";
}

export function* setWorkspacePayerSteps(
  q: Q,
  input: { workspaceId: string; userId: string; payer: WorkPayer; from?: WorkPayer; now: number },
): Steps<boolean> {
  const { workspaceId, userId, payer, from, now } = input;
  if (from !== undefined && (yield* workspacePayerSteps(q, workspaceId)) !== from) return false;
  yield* updateSettingSteps(q, key(workspaceId), () => payer);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "settings.work-payer",
    subject: payer === "workspace" ? "The workspace pays for new work" : "Members pay for new work",
    now,
  });
  yield* enqueueRunnerSetupChecksSteps(q, now);
  return true;
}

export function* workspacePaidItemsSteps(q: Q, itemIds: readonly string[]): Steps<Set<string>> {
  const paid = new Set<string>();
  for (const itemId of itemIds) {
    const workspaceId = yield* ownerWorkspaceSteps(q, itemId);
    if (workspaceId && (yield* workPayerSteps(q, workspaceId, itemId)) === "workspace")
      paid.add(itemId);
  }
  return paid;
}
