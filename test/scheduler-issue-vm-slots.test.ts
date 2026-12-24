import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  listQueuePositions,
  recordRebaseReturn,
  runnerTaskSlotsSteps,
  saveVmHostSteps,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type ItemRunnerVerdict,
  type ItemRunnerVerdicts,
  type Q,
} from "../src/db";
import { issueVmPlacementSteps } from "../src/issue-vm";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { saveChangedPaths } from "./pglite-fixtures";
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

test("VM hosts are excluded from task runner slots", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, userId } = await workspaceWithRunners(db);
    const worker = await pair("worker", 2, null);
    const host = await pair("vm-host", 4, null);
    await db.run((q) =>
      saveVmHostSteps(q, {
        runnerId: host,
        vmVcpus: 2,
        vmMemoryGb: 4,
        vmDiskGb: 30,
        reserveVcpus: 4,
        reserveMemoryGb: 8,
        slotCap: null,
        updatedAt: NOW,
        updatedBy: userId,
      }),
    );
    const slots = await db.run((q) => runnerTaskSlotsSteps(q, NOW, NOW - 60_000));
    expect(slots.map((row) => [row.id, row.capacity])).toEqual([[worker, 2]]);
  } finally {
    await close();
  }
});

test("session grace and account limits do not overflow to issue VMs", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue } = await workspaceWithRunners(db);
    const runnerId = await pair("owner", 1, null);
    await queue("running-slot");
    const requested: string[] = [];
    const pass = () =>
      dispatch(db, {
        now: NOW,
        admission: workspaceAdmission(db),
        itemRunners: (_q, itemId) =>
          syncSteps((): ItemRunnerVerdicts => {
            if (itemId === "grace-item")
              return {
                repository: "pmdroid/paws-app",
                agent: "claude",
                sessionWaitRunnerId: runnerId,
                runners: [{ id: runnerId, name: "owner", rejection: null, hostConfig: null }],
              };
            if (itemId === "quota-item")
              return {
                repository: "pmdroid/paws-app",
                agent: "claude",
                runners: [
                  {
                    id: runnerId,
                    name: "owner",
                    rejection: "agent account quota cooldown",
                    code: "quota_cooldown",
                    hostConfig: null,
                  },
                ],
              };
            return {
              repository: "pmdroid/paws-app",
              agent: "claude",
              runners: [{ id: runnerId, name: "owner", rejection: null, hostConfig: null }],
            };
          }),
        issueVm: (_q, itemId) => {
          requested.push(itemId);
          return syncSteps(() => ({ wait: "Waiting for its issue VM" }));
        },
      });
    // Occupy the runner's single slot first.
    expect(await pass()).toEqual(["running-slot"]);
    requested.length = 0;

    // Now queue an item in session grace and a quota-blocked item: neither should overflow to a new issue VM.
    for (const id of ["grace-item", "quota-item"]) await queue(id);
    expect(await pass()).toEqual([]);
    expect(requested).toEqual([]);
  } finally {
    await close();
  }
});

test("read-only setup pre-pass and overlap holds do not eagerly create issue VMs", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const runnerId = await pair("other-runner", 1, null);
    await queue("a-first");
    await queue("b-overlap");
    await saveChangedPaths(db, {
      itemId: "a-first",
      head: "head-a",
      paths: ["src/hot.ts"],
      recordedAt: NOW,
    });
    await saveChangedPaths(db, {
      itemId: "b-overlap",
      head: "head-b",
      paths: ["src/hot.ts"],
      recordedAt: NOW,
    });
    await recordRebaseReturn(db, {
      itemId: "a-first",
      jobId: 1,
      candidate: "old",
      reason: "merge",
      files: ["src/hot.ts"],
      recordedAt: NOW,
    });
    const setupItems: string[] = [];
    // `a-first` has a personal runner (admitted in this tick); `b-overlap` has no personal runner
    // so it enters `order` (as a deferred overlap waiter) and hits the `setup` pre-pass before
    // `overlapping(item, occupants)` holds it behind `a-first`.
    const admitted = await dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      conflictProne: { conflicts: 1, days: 7 },
      ownerHasRunner: (_q, itemId) => syncSteps(() => itemId === "a-first"),
      onRunnerSetup: (ids) => void setupItems.push(...ids),
      itemRunners: (_q, itemId) =>
        syncSteps(() =>
          itemId === "a-first"
            ? {
                repository: "pmdroid/paws-app",
                agent: "claude",
                runners: [
                  { id: runnerId, name: "other-runner", rejection: null, hostConfig: null },
                ],
              }
            : { repository: "pmdroid/paws-app", agent: "claude", runners: [] },
        ),
      issueVm: (q, itemId, opts) =>
        issueVmPlacementSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId,
          providers: ["boat"],
          now: NOW,
          ...(opts?.create === undefined ? {} : { create: opts.create }),
        }),
    });
    expect(admitted).toEqual(["a-first"]);
    // Owner has a VM provider so `b-overlap` is not put on runner_setup_hold,
    // AND no issue_vm row was created eagerly in the setup pre-pass or before the overlap check.
    expect(setupItems).toEqual([]);
    expect(await db.run((q) => latestItemIssueVmSteps(q, "a-first"))).toBeNull();
    expect(await db.run((q) => latestItemIssueVmSteps(q, "b-overlap"))).toBeNull();
  } finally {
    await close();
  }
});

type Refusal = ItemRunnerVerdict["code"] | null;
const refusals: {
  name: string;
  owner: Refusal | "none";
  foreignVm?: true;
  grace?: true;
  admitted: string[];
  requested: string[];
}[] = [
  { name: "full owner runner", owner: "no_free_capacity", admitted: [], requested: ["a"] },
  {
    name: "full owner runner and another item's asleep VM",
    owner: "no_free_capacity",
    foreignVm: true,
    admitted: [],
    requested: ["a"],
  },
  {
    name: "only another item's asleep VM",
    owner: "none",
    foreignVm: true,
    admitted: [],
    requested: ["a"],
  },
  { name: "account limit", owner: "account_concurrency_limit", admitted: [], requested: [] },
  { name: "not yours", owner: "not_yours", admitted: [], requested: [] },
  { name: "paused", owner: "paused", admitted: [], requested: [] },
  {
    name: "full runner during session grace",
    owner: "no_free_capacity",
    grace: true,
    admitted: [],
    requested: [],
  },
  { name: "free owner runner", owner: null, admitted: ["a"], requested: [] },
];

test.each(refusals)("issue VM overflow with $name", async (input) => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    const runners: ItemRunnerVerdict[] = [];
    if (input.foreignVm) {
      const vmRunner = await pair("paws-iv-other", 1, null);
      await queue("other");
      await db.run(function* (q) {
        yield* q.exec(
          q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, "other")),
        );
        const id = yield* insertIssueVmSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId: "other",
          provider: "boat",
          now: NOW,
        });
        yield* updateLiveIssueVmStateSteps(q, { id, state: "asleep", now: NOW });
        yield* q.exec(
          q.orm.update(q.t.issueVm).set({ runnerId: vmRunner }).where(eq(q.t.issueVm.id, id)),
        );
      });
      runners.push({
        id: vmRunner,
        name: "paws-iv-other",
        rejection: "offline",
        code: "offline",
        hostConfig: null,
      });
    }
    if (input.owner !== "none")
      runners.push({
        id: owner,
        name: "owner",
        rejection: input.owner === null ? null : String(input.owner),
        ...(input.owner === null ? {} : { code: input.owner }),
        hostConfig: null,
      });
    await queue("a");
    const requested: string[] = [];
    const admitted = await dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: () =>
        syncSteps(() => ({
          repository: "pmdroid/paws-app",
          agent: "claude",
          runners,
          ...(input.grace ? { sessionWaitRunnerId: owner } : {}),
        })),
      issueVm: (_q, itemId) => {
        requested.push(itemId);
        return syncSteps(() => ({ wait: "Waiting for its issue VM" }));
      },
    });
    expect(admitted).toEqual(input.admitted);
    expect(requested).toEqual(input.requested);
  } finally {
    await close();
  }
});
