import { FakeClock } from "../../src/core";
import {
  claimNextJob,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  updateRunnerStatus,
  type Db,
} from "../../src/db";
import { issueVmPlacementSteps } from "../../src/issue-vm";
import {
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerScopeSteps,
  itemRunnerVerdictsSteps,
} from "../../src/runner-placement";
import { NOW, workspaceWithRunners } from "../runner-slot-fixture";
import { seedSettings } from "../saved-settings";
import type { Proof } from "./harness";
import { listing } from "../vm-providers";

const clock = new FakeClock(NOW);
let store: Db;

export default {
  covers: ["src/scheduler/scheduler.ts", "src/db/{jobs,scheduling}.ts"],
  summary:
    "A restarted Paws requests an issue VM within two ticks for an item whose start claim was lost and whose owner's runner was revoked.",
  agents: { reviewer: { agent: "claude", model: "opus" } },
  clock,
  agent: () => [],
  itemRunners: (q, itemId, profile, now) =>
    itemRunnerVerdictsSteps(q, store, { itemId, ...profile, now }),
  ownerHasRunner: (q, itemId, use, now) =>
    itemOwnerHasEligibleRunnerSteps(q, { itemId, ...use, now }),
  runnerSetup: () => ({
    issueVm: function* (q, itemId, now, options) {
      const scope = yield* itemOwnerScopeSteps(q, itemId);
      return scope
        ? yield* issueVmPlacementSteps(q, {
            ...scope,
            memberUserId: scope.ownerUserId,
            itemId,
            now,
            repository: listing("exe-dev"),
            providers: ["exe-dev"],
            create: options?.create,
          })
        : null;
    },
  }),
  async run(proof) {
    store = proof.store;
    const { workspace, userId, queue, pair } = await workspaceWithRunners(store);
    await seedSettings(store, "[issue_vm]\nper_member = 2\n");
    const runnerId = await pair("owner-runner");
    await queue("lost-item");
    await proof.dispatch();
    const claimed = await claimNextJob(store, { leaseMs: 30_000, now: clock.now() });
    proof.expect("A worker claims the admitted start", claimed?.queue === "item.start", claimed);
    await updateRunnerStatus(store, {
      workspaceId: workspace.id,
      userId,
      runnerId,
      status: "revoked",
      now: clock.now(),
    });
    clock.advance(60_000);
    await proof.restart();
    store = proof.store;
    await proof.dispatch();
    clock.advance(30_000);
    await proof.dispatch();
    const requested = () => store.run((q) => latestItemIssueVmSteps(q, "lost-item"));
    // Why: The second tick can return before its request is saved. No further tick runs here.
    for (let wait = 0; wait < 500 && !hasLiveIssueVm(await requested()); wait++)
      await Bun.sleep(20);
    const created = await requested();
    proof.expect(
      "The restarted process requests an issue VM within two ticks",
      hasLiveIssueVm(created),
      created?.state ?? null,
    );
  },
} satisfies Proof;
