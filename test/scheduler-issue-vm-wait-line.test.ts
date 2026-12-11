import { expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  listItemHolds,
  modelsNotProbedReason,
  setIssueVmRunnerSteps,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type IssueVmState,
  type ItemRunnerVerdict,
  type Q,
} from "../src/db";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const ELSEWHERE = "the item runs only in its own issue VM";

const cases: { name: string; state: IssueVmState; rejection: string | null; line: string }[] = [
  {
    name: "a VM still being created",
    state: "creating",
    rejection: null,
    line: "Waiting for its issue VM to start.",
  },
  {
    name: "an awake VM with no free slot",
    state: "awake",
    rejection: null,
    line: "Its issue VM is starting: waiting for its slot to free up.",
  },
  {
    name: "an awake VM with unprobed models",
    state: "awake",
    rejection: modelsNotProbedReason("claude"),
    line: "Its issue VM is starting: checking the agent's models.",
  },
  {
    name: "an awake VM refused for another reason",
    state: "awake",
    rejection: "offline",
    line: "Its issue VM own-vm can't take it: offline",
  },
];

test.each(cases)(
  "an issue-VM-only item's wait line for $name",
  async ({ state, rejection, line }) => {
    const { db, close } = await tempStore();
    try {
      const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
      const ownRunner = await pair("own-vm", 1, null);
      const otherRunner = await pair("other-vm", 1, null);
      const shared = await pair("shared", 1, null);
      const vm = (itemId: string, runnerId: string, vmState: IssueVmState) =>
        db.run(function* (q) {
          const id = yield* insertIssueVmSteps(q, {
            workspaceId: workspace.id,
            memberUserId: userId,
            itemId,
            provider: "boat",
            now: NOW,
          });
          if (vmState !== "creating") {
            yield* setIssueVmRunnerSteps(q, { id, runnerId });
            yield* updateLiveIssueVmStateSteps(q, { id, state: vmState, now: NOW });
          }
        });
      const runners: Record<string, ItemRunnerVerdict[]> = {
        busy: [{ id: ownRunner, name: "own-vm", rejection: null, hostConfig: null }],
        a: [
          { id: shared, name: "shared", rejection: ELSEWHERE, hostConfig: null },
          { id: otherRunner, name: "other-vm", rejection: "offline", hostConfig: null },
          { id: ownRunner, name: "own-vm", rejection, hostConfig: null },
        ],
        plain: [
          { id: shared, name: "shared", rejection: "paused", hostConfig: null },
          { id: otherRunner, name: "other-vm", rejection: "offline", hostConfig: null },
        ],
      };
      const pass = () =>
        dispatch(db, {
          now: NOW,
          admission: workspaceAdmission(db),
          itemRunners: (_q: Q, itemId: string) =>
            syncSteps(() => ({
              repository: REPOSITORY,
              agent: "claude",
              runners: runners[itemId]!,
            })),
        });
      await queue("busy");
      expect(await pass()).toEqual(["busy"]);
      for (const id of ["a", "other", "plain"]) await queue(id);
      await vm("a", ownRunner, state);
      await vm("other", otherRunner, "asleep");
      runners.other = runners.plain!;
      await pass();
      const holds = await listItemHolds(db);
      expect(holds.find((hold) => hold.itemId === "a")?.blockers).toEqual([line]);
      expect(holds.find((hold) => hold.itemId === "plain")?.blockers).toEqual([
        `No runner can take ${REPOSITORY}: shared: paused`,
      ]);
    } finally {
      await close();
    }
  },
);
