import { expect, test } from "bun:test";
import { listQueuePositions, syncSteps, type ItemRunnerVerdicts, type Q } from "../src/db";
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
