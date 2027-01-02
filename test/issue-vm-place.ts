import type { RunAgentOptions, RunAgentResult } from "../src/acp";
import {
  closeIssueVmAwakeSteps,
  createAgentAccount,
  hasLiveIssueVm,
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  setIssueVmRunnerSteps,
  updateLiveIssueVmStateSteps,
  type Db,
} from "../src/db";
import { markIssueVmAwakeSteps } from "../src/issue-vm";
import { revokeIssueVmRunnerSteps } from "../src/issue-vm/records";
import type { OrchestratorOptions } from "../src/loop";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { boundPlacementAccounts } from "./bound-runner-account";
import { followTurn } from "./followed-turn";
import { currentRunnerHost, seed, seedCredential, signInFixtureRunner } from "./pglite-fixtures";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { seedRunner } from "./runner-rows";
import { seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE } from "./start-work";

export const PERSONAL_RUNNER = "personal";
const AGENTS = ["claude", "codex"];

/* Invariant: Call this before the first `startIssue()` or reconciliation. Without these accounts the item gets a runner-setup hold. */
export async function seedVmAccounts(db: Db): Promise<void> {
  await seedTestWorkspace(db);
  for (const agent of AGENTS) {
    const owner = { workspaceId: TEST_WORKSPACE, ownerUserId: TEST_STARTER };
    const { id } = await createAgentAccount(db, { ...owner, agent, now: 0 });
    await seedCredential(db, id, agent);
  }
  const workspaceId = TEST_WORKSPACE;
  const lastSeenAt = Date.now();
  await seedRunner(db, PERSONAL_RUNNER, { workspaceId, ownerUserId: TEST_STARTER, lastSeenAt });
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

/* Why: Retires the VM as the sweep does: its runner is revoked and its awake time ends. */
export async function deleteIssueVm(db: Db, itemId: string, now: number): Promise<void> {
  await db.transaction(function* (q) {
    const vm = (yield* latestItemIssueVmSteps(q, itemId))!;
    yield* updateLiveIssueVmStateSteps(q, { ...vm, state: "deleted", now });
    yield* closeIssueVmAwakeSteps(q, { issueVmId: vm.id, now });
    yield* revokeIssueVmRunnerSteps(q, vm, now);
  });
}

/* Why: The real backend picks the runner and times out. Only the runner's answer is made up: `answer` gets the runner that was asked, and null lets the time run out. */
export async function prepareRemotely(
  store: Db,
  itemId: string,
  options: RunAgentOptions,
  answer: (runnerId: string) => Promise<RunAgentResult | null>,
): Promise<RunAgentResult> {
  let late = 0;
  const now = () => Date.now() + late;
  for (const { id } of await store.run((q) => q.all(q.orm.select().from(q.t.runner))))
    for (const agent of AGENTS) await signInFixtureRunner(store, id, agent);
  await boundPlacementAccounts(store);
  const work = createRunnerWork({ store, eventKey: Buffer.alloc(32), now });
  const health = createRunnerHealth({ store, work, now });
  const backend = createRemoteAgentRunner({
    ...{ store, work, now, instanceId: await runnerFixtureInstance(store), pollIntervalMs: 5 },
    results: createRunnerResults({ store, work }),
    placement: createRunnerPlacement({ store, now }),
    health: {
      ...health,
      async read(runnerId, commandId) {
        const result = await answer(runnerId);
        if (!result) late = 120_000;
        return (result && { ...result, executionId: commandId, commandId }) as Awaited<
          ReturnType<typeof health.read>
        >;
      },
    },
    fetchCandidate: () => Promise.reject(new Error("A preparation has no candidate")),
  });
  return await followTurn(backend, itemId)(options);
}
