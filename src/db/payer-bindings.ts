import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  bindAgentAccountSteps,
  holderSignInsSteps,
  lockOwnerAccountBindingsSteps,
} from "./agent-accounts";
import type { Q, Steps } from "./db";
import { latestItemIssueVmSteps } from "./issue-vms";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { notVmHostEnrollmentWhere } from "./vm-hosts";
import { ranTurnOnSteps } from "./work-account-policy";
import { runnerPayerSteps, workspacePayerSteps, type WorkPayer } from "./work-payer";
import { lockWorkspaceKeysSteps } from "./workspace-keys";

/* Security: A runner gets the accounts of whoever pays for its work, and no others. */
export function* bindPayerAccountsToRunnerSteps(q: Q, runnerId: string, now: number) {
  const { runner: r } = q.t;
  const runner = yield* q.one(
    q.orm
      .select({ workspaceId: r.workspaceId, ownerUserId: r.ownerUserId })
      .from(r)
      .where(
        and(
          eq(r.id, runnerId),
          eq(r.status, "active"),
          isNull(r.revokedAt),
          notVmHostEnrollmentWhere(q, r.id),
        ),
      ),
  );
  if (!runner) return;
  const workspace = (yield* runnerPayerSteps(q, runnerId)) === "workspace";
  const holder = { ...runner, ...(workspace ? { ownerUserId: null } : {}), workspace, types: {} };
  yield* lockOwnerAccountBindingsSteps(q, holder);
  for (const account of yield* holderSignInsSteps(q, holder, undefined, runnerId))
    yield* bindAgentAccountSteps(q, {
      workspaceId: runner.workspaceId,
      userId: holder.ownerUserId,
      accountId: account.id,
      runnerId,
      now,
    });
}

/* Security: The VM must not keep an account of the payer that the work left. */
function* removePayerBindingsSteps(q: Q, runnerId: string, payer: WorkPayer, now: number) {
  const { agentAccountBinding: b, agentAccount: a } = q.t;
  const owner = a.ownerUserId;
  const accounts = q.orm
    .select({ id: a.id })
    .from(a)
    .where(payer === "workspace" ? isNull(owner) : isNotNull(owner));
  yield* q.exec(
    q.orm
      .update(b)
      .set({ removedAt: now })
      .where(and(eq(b.runnerId, runnerId), isNull(b.removedAt), inArray(b.accountId, accounts))),
  );
}

/* Why: Started work keeps its payer while that payer's account works. Call this when it doesn't:
 * the whole item then goes to whoever pays in the workspace now, and its VM keeps the saved work.
 * Work that ran on a member's account stays there, so a workspace key never takes it over.
 * True when the payer changed. */
export function* followWorkspacePayerSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const w = q.t.workItem;
  const workspaceId = (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return false;
  yield* lockWorkspaceKeysSteps(q, workspaceId);
  const item = yield* q.one(
    q.orm.select({ paidBy: w.paidBy }).from(w).where(eq(w.id, itemId)).for("update"),
  );
  const payer = yield* workspacePayerSteps(q, workspaceId);
  if (!item?.paidBy || item.paidBy === payer) return false;
  if (payer === "workspace" && (yield* ranTurnOnSteps(q, itemId, "member"))) return false;
  yield* q.exec(q.orm.update(w).set({ paidBy: payer }).where(eq(w.id, itemId)));
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (!vm?.runnerId) return true;
  yield* removePayerBindingsSteps(q, vm.runnerId, item.paidBy, now);
  yield* bindPayerAccountsToRunnerSteps(q, vm.runnerId, now);
  return true;
}
