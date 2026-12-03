import { expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  listQueuePositions,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type ItemRunnerVerdicts,
  type Q,
} from "../src/db";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("an item admitted on its issue VM counts as a busy runner slot", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue } = await workspaceWithRunners(db);
    const shared = await pair("shared", 1, null);
    const vm = await pair("vm", 1, null);
    for (const id of ["a-vm", "b", "c"]) await queue(id);
    const verdicts = (itemId: string): ItemRunnerVerdicts | null =>
      itemId === "a-vm"
        ? null
        : {
            repository: "pmdroid/paws-app",
            agent: "claude",
            runners: [{ id: shared, name: "shared", rejection: null, hostConfig: null }],
          };
    const admitted = await dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: (_q: Q, itemId: string) => syncSteps(() => verdicts(itemId)),
      issueVm: (_q: Q, itemId: string) =>
        syncSteps(() => (itemId === "a-vm" ? { runnerId: vm } : null)),
    });
    expect(admitted).toEqual(["a-vm", "b"]);
    expect(
      (await listQueuePositions(db)).map(({ itemId, position, busySlots, totalSlots }) => [
        itemId,
        position,
        `${busySlots}/${totalSlots}`,
      ]),
    ).toEqual([["c", 1, "2/2"]]);
  } finally {
    await close();
  }
});

const placements: {
  name: string;
  runner: boolean;
  items: string[];
  admitted: string[];
}[] = [
  { name: "a free owner runner", runner: true, items: ["a"], admitted: ["a"] },
  { name: "a full owner runner", runner: true, items: ["b"], admitted: [] },
  { name: "no owner runner", runner: false, items: ["a"], admitted: [] },
  { name: "a live asleep VM", runner: true, items: ["a"], admitted: [] },
  { name: "two items and one free slot", runner: true, items: ["a", "b"], admitted: ["a"] },
];

test.each(placements)("placement with $name", async ({ name, runner, items, admitted }) => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const runnerId = runner ? await pair("owner", 1, null) : null;
    const insertVm = (q: Q, itemId: string) =>
      insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId,
        provider: "boat",
        now: NOW,
      });
    const requested: string[] = [];
    const pass = () =>
      dispatch(db, {
        now: NOW,
        admission: workspaceAdmission(db),
        itemRunners: () =>
          syncSteps(() =>
            runnerId
              ? {
                  repository: "pmdroid/paws-app",
                  agent: "claude",
                  runners: [{ id: runnerId, name: "owner", rejection: null, hostConfig: null }],
                }
              : null,
          ),
        ownerHasRunner: () => syncSteps(() => runner),
        issueVm: function* (q, itemId) {
          requested.push(itemId);
          if (!(yield* latestItemIssueVmSteps(q, itemId))) yield* insertVm(q, itemId);
          return { wait: "Waiting for its issue VM" };
        },
      });
    if (name === "a full owner runner") {
      await queue("a");
      expect(await pass()).toEqual(["a"]);
      requested.length = 0;
    }
    for (const id of items) await queue(id);
    if (name === "a live asleep VM")
      await db.run(function* (q) {
        const id = yield* insertVm(q, "a");
        yield* updateLiveIssueVmStateSteps(q, { id, state: "asleep", now: NOW });
      });
    expect(await pass()).toEqual(admitted);
    const vmItems = items.filter((id) => !admitted.includes(id));
    expect(requested).toEqual(vmItems);
    for (const id of items) {
      const vm = await db.run((q) => latestItemIssueVmSteps(q, id));
      const state = !vmItems.includes(id)
        ? null
        : name === "a live asleep VM"
          ? "asleep"
          : "creating";
      expect(vm?.state ?? null).toBe(state);
    }
  } finally {
    await close();
  }
});
