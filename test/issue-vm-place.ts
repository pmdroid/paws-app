import { eq } from "drizzle-orm";
import {
  createAgentAccount,
  hasLiveIssueVm,
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  setIssueVmRunnerSteps,
  type Db,
} from "../src/db";
import { markIssueVmAwakeSteps } from "../src/issue-vm";
import type { OrchestratorOptions } from "../src/loop";
import { currentRunnerHost, seed, seedCredential } from "./pglite-fixtures";
import { seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE } from "./start-work";

/* Invariant: Call this before the first `startIssue()` or reconciliation. Without these accounts the item gets a runner-setup hold. */
export async function seedVmAccounts(db: Db): Promise<void> {
  await seedTestWorkspace(db);
  for (const agent of ["claude", "codex"]) {
    const owner = { workspaceId: TEST_WORKSPACE, ownerUserId: TEST_STARTER };
    const { id } = await createAgentAccount(db, { ...owner, agent, now: 0 });
    await seedCredential(db, id, agent);
  }
}

/* Invariant: Only this makes the item's VMs: an awake one with its own runner, and the next one once that is gone. */
export function placeIssueVms(provider = "boat"): NonNullable<OrchestratorOptions["issueVm"]> {
  return function* (q, itemId, now, options) {
    const latest = yield* latestItemIssueVmSteps(q, itemId);
    if (latest && hasLiveIssueVm(latest))
      return latest.state === "awake" && latest.runnerId !== null
        ? { runnerId: latest.runnerId }
        : { wait: "Waiting for its issue VM" };
    if (options?.create === false) return { prepare: true };
    const id = yield* insertIssueVmSteps(q, {
      ...{ workspaceId: TEST_WORKSPACE, memberUserId: TEST_STARTER, itemId, provider, now },
    });
    const runnerId = `runner-${id}`;
    yield* q.exec(
      q.orm.insert(q.t.runner).values({
        ...{ id: runnerId, workspaceId: TEST_WORKSPACE, ownerUserId: TEST_STARTER },
        ...{ name: runnerId, isolation: "issue_vm", status: "active" },
        ...{ createdAt: now, lastSeenAt: now },
      }),
    );
    yield* q.exec(currentRunnerHost(q, runnerId, now));
    yield* setIssueVmRunnerSteps(q, { id, runnerId });
    yield* markIssueVmAwakeSteps(q, { id, generation: 0, now });
    return { runnerId };
  };
}

export function deleteIssueVm(db: Db, itemId: string, now: number): Promise<void> {
  return seed(db, (q) =>
    q.orm
      .update(q.t.issueVm)
      .set({ state: "deleted", deletedAt: now, stateAt: now })
      .where(eq(q.t.issueVm.itemId, itemId)),
  );
}
