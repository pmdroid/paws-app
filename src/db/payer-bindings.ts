import { and, eq, isNull } from "drizzle-orm";
import {
  bindAgentAccountSteps,
  holderSignInsSteps,
  lockOwnerAccountBindingsSteps,
} from "./agent-accounts";
import type { Q } from "./db";
import { notVmHostEnrollmentWhere } from "./vm-hosts";
import { runnerPayerSteps } from "./work-payer";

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
