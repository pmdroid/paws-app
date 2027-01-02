import {
  createAgentAccount,
  latestItemIssueVmSteps,
  setIssueVmRunnerSteps,
  type Db,
  type Q,
} from "../src/db";
import { markIssueVmAwakeSteps, recordIssueVmSteps, setIssueVmStateSteps } from "../src/issue-vm";
import { seedCredential } from "./pglite-fixtures";
import { TEST_STARTER, TEST_WORKSPACE } from "./start-work";

const vmRunner = (vm: string) => `runner-${vm}`;

export function* insertTestVmSteps(q: Q, itemId: string, provider = "boat", now = Date.now()) {
  const owner = { workspaceId: TEST_WORKSPACE, memberUserId: TEST_STARTER };
  const id = yield* recordIssueVmSteps(q, { ...owner, itemId, provider, now });
  yield* q.exec(
    q.orm.insert(q.t.runner).values({
      id: vmRunner(id),
      workspaceId: TEST_WORKSPACE,
      ownerUserId: TEST_STARTER,
      name: vmRunner(id),
      isolation: "issue_vm",
      status: "active",
      createdAt: now,
      lastSeenAt: now,
      tokenHash: vmRunner(id),
    }),
  );
  yield* setIssueVmRunnerSteps(q, { id, runnerId: vmRunner(id) });
  yield* markIssueVmAwakeSteps(q, { id, generation: 0, now });
}

/* Why: A provider that deletes and makes a VM at once, so only the loop decides when the VM is replaced. */
export function* placeTestVmSteps(q: Q, itemId: string, now: number) {
  const latest = yield* latestItemIssueVmSteps(q, itemId);
  if (latest?.state === "awake") return { runnerId: latest.runnerId! };
  if (latest) yield* setIssueVmStateSteps(q, { ...latest, state: "deleted", now });
  yield* insertTestVmSteps(q, itemId, latest?.provider, now);
  return { wait: "Waiting for its issue VM", why: { code: "creating" as const } };
}

/* Why: Work that needs an issue VM waits until its owner has an account for each agent. */
export async function seedTestAccounts(db: Db) {
  for (const agent of ["claude", "codex"]) {
    const account = await createAgentAccount(db, {
      ownerUserId: TEST_STARTER,
      workspaceId: TEST_WORKSPACE,
      agent,
      now: 0,
    });
    await seedCredential(db, account.id, agent);
  }
}
