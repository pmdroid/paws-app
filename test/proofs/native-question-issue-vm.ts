import assert from "node:assert/strict";
import { RunnerUnavailableError } from "../../src/core";
import { runAgent } from "../../src/acp";
import {
  createAgentAccount,
  getWorkItem,
  getWorkItemRepository,
  latestItemIssueVmSteps,
} from "../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
  itemIssueVmRepositorySteps,
} from "../../src/issue-vm";
import { itemOwnerScopeSteps } from "../../src/runner-placement";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { seedCredential } from "../pglite-fixtures";
import { enrollingVmDriver } from "./fixtures/enrolling-vm";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const ANSWER = "Paws retries a failed check three times, then asks.";
const driver = createFakeIssueVmDriver();

export default {
  covers: [
    "src/issue-vm/dispatch.ts",
    "src/loop/issue-vm-placement.ts",
    "test/proofs/fixtures/enrolling-vm.ts",
  ],
  summary:
    "A question with no repository, in a workspace with one connected repository and no free runner, gets one default issue VM and is answered on it. A restart asks for no second VM, and no repository is attached.",
  forbidLinear: true,
  runnerSetup: () => ({
    eligibleRunner: async () => null,
    issueVm: function* (q, itemId, now, options) {
      const scope = yield* itemOwnerScopeSteps(q, itemId);
      assert(scope);
      return yield* issueVmPlacementSteps(q, {
        workspaceId: scope.workspaceId,
        memberUserId: scope.ownerUserId,
        itemId,
        now,
        providers: ["exe-dev"],
        create: options?.create,
        repository: yield* itemIssueVmRepositorySteps(q, {
          itemId,
          admitted: options?.repository,
          configured: [],
          source: ({ owner, repo }) => ({
            name: `${owner}/${repo}`,
            read: () => ({ resources: { cpus: 2, memory_gb: 4 }, packages: [] }),
          }),
        }),
      });
    },
  }),
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: (itemId) => async (input) => {
      const vm = await db.run((q) => latestItemIssueVmSteps(q, itemId));
      if (!vm?.runnerId || driver.vms.get(vm.id) !== "on")
        throw new RunnerUnavailableError("No runner is free");
      await input.onEvent?.({
        type: "session_update",
        sessionId: "answer",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
      });
      return {
        role: input.role,
        stopReason: "end_turn",
        authRequired: false,
        agentExited: true,
        cancelled: false,
        timedOut: false,
      };
    },
  }),
  agent: () => [],
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    for (const agent of ["codex", "claude"] as const) {
      const account = await createAgentAccount(proof.store, {
        workspaceId: WORKSPACE,
        ownerUserId: ADMIN,
        agent,
        label: agent,
        now: Date.now(),
      });
      await seedCredential(proof.store, account.id, agent);
    }
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-question-issue-vm",
        title: "Explain the retry policy",
        brief: "How often does Paws retry a failed check?",
        mode: "answer",
      }),
    );
    assert(started.ok);
    const itemId = started.item.id;
    const vms = () => proof.store.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
    await proof.dispatch();
    assert(
      await proof.waitFor(
        "the question asks for a VM",
        async () => (await vms()).length > 0,
        15_000,
      ),
    );
    await proof.restart();
    await proof.dispatch();
    const [vm, ...others] = await vms();
    proof.expect(
      "one default VM is requested, also after a restart",
      others.length === 0 &&
        vm?.itemId === itemId &&
        vm.spec?.vcpus === 4 &&
        vm.spec.memoryGb === 8,
      { vm, others },
    );
    const owner = { workspaceId: WORKSPACE, userId: ADMIN };
    const enrolling = enrollingVmDriver(proof.store, driver, owner, []);
    const sweep = createIssueVmSweep(proof.store, {
      drivers: { "exe-dev": enrolling.driver },
      now: Date.now,
    });
    await sweep();
    await sweep();
    await proof.dispatch();
    proof.expect(
      "the question is answered on the VM",
      await proof.waitFor(
        "the answer completes the question",
        async () => (await getWorkItem(proof.store, itemId))?.state === "completed",
        15_000,
      ),
    );
    proof.expect(
      "the connected repository is not attached",
      (await getWorkItemRepository(proof.store, itemId)) === null,
    );
    proof.expect("no second VM was made", (await vms()).length === 1);
  },
} satisfies Proof;
