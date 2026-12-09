import { FakeClock } from "../../src/core";
import {
  getWorkItem,
  listAgentBindings,
  listItemHolds,
  noteRunnerSeenSteps,
  removeAgentBinding,
  updateRunnerStatus,
  type Db,
} from "../../src/db";
import { issueVmPlacementSteps } from "../../src/issue-vm";
import {
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerScopeSteps,
  itemRunnerVerdictsSteps,
} from "../../src/runner-placement";
import { reportFixtureBindings } from "../pglite-fixtures";
import { NOW, REPOSITORY, workspaceWithRunners } from "../runner-slot-fixture";
import { seedSettings } from "../saved-settings";
import type { Proof } from "./harness";

const clock = new FakeClock(NOW);
const name = "member-runner";
const line = `Your runner ${name} is paused. Resume it on the Runners page to start this issue.`;
let store: Db;

export default {
  covers: [
    "src/{issue-vm/dispatch,runner-placement/{eligible,fit},loop/orchestrator,scheduler/scheduler}.ts",
  ],
  summary: "A queued item tells its owner to resume their runner once per pause.",
  env: { PAWS_DEFAULT_REVIEWER_AGENT: "claude", PAWS_DEFAULT_REVIEWER_MODEL: "opus" },
  clock,
  agent: () => [],
  itemRunners: (q, itemId, profile, now) =>
    itemRunnerVerdictsSteps(q, store, { itemId, ...profile, now }),
  ownerHasRunner: (q, itemId, agent, now) =>
    itemOwnerHasEligibleRunnerSteps(q, { itemId, agent, now }),
  runnerSetup: () => ({
    issueVm: function* (q, itemId, now, options) {
      const scope = yield* itemOwnerScopeSteps(q, itemId);
      return scope
        ? yield* issueVmPlacementSteps(q, {
            ...scope,
            memberUserId: scope.ownerUserId,
            itemId,
            now,
            providers: ["exe-dev"],
            create: options?.create,
          })
        : null;
    },
  }),
  async run(proof) {
    store = proof.store;
    const { workspace, userId, queue, pair } = await workspaceWithRunners(store);
    await seedSettings(store, "[issue_vm]\nper_member = 0\n");
    const runnerId = await pair(name, 1, [REPOSITORY]);
    const actor = { workspaceId: workspace.id, userId, runnerId };
    const setStatus = (status: "active" | "paused" | "revoked") =>
      updateRunnerStatus(store, { ...actor, status, now: clock.now() });
    await setStatus("paused");
    const [binding] = await listAgentBindings(store, workspace.id);
    await removeAgentBinding(store, { ...actor, bindingId: binding!.id, now: clock.now() });
    await reportFixtureBindings(store, workspace.id, runnerId, clock.now());
    const bound = async () =>
      (await listAgentBindings(store, workspace.id)).some(({ removedAt }) => removedAt === null);
    await queue("paused-item");
    for (let i = 0; i < 3; i++) await proof.dispatch();
    const hold = async () => (await listItemHolds(store))[0]?.blockers;
    const activities = () => proof.linear.progress.filter(({ body }) => body === line);
    await proof.flushLinear();
    const item = await getWorkItem(store, "paused-item");
    proof.expect("The item stays queued", item?.state === "queued", item?.state);
    proof.expect(
      "The hold tells the owner to resume while the runner has no live binding",
      Bun.deepEquals(await hold(), [line]) && !(await bound()),
    );
    proof.expect(
      "Three dispatches send one exact reminder to the item's session",
      activities().length === 1 && activities()[0]?.sessionId === "session-paused-item",
      proof.linear.progress,
    );
    await setStatus("active");
    proof.expect("Resuming creates the account binding", await bound());
    clock.advance(130_000);
    await store.run((q) => noteRunnerSeenSteps(q, runnerId, clock.now()));
    await setStatus("paused");
    await proof.dispatch();
    await proof.flushLinear();
    proof.expect("Pausing again sends one more reminder", activities().length === 2, activities());
    await setStatus("revoked");
    await seedSettings(store, "[issue_vm]\nworkspace_max = 0\n");
    await proof.dispatch();
    const noRunner = "No runner can take this issue: Owner has no runner and issue VMs are off.";
    proof.expect("The hold explains why work waits", Bun.deepEquals(await hold(), [noRunner]));
  },
} satisfies Proof;
