import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  hasLiveIssueVm,
  insertIssueVmSteps,
  insertRun,
  latestItemIssueVmSteps,
  schedulerRunnerSlotsSteps,
  setJournalSink,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type ItemRunnerVerdicts,
  type Q,
} from "../src/db";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("an overflow decision journals its slot terms once a minute", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const { pair, queue } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    const item = `a-${crypto.randomUUID()}`;
    await queue(item);
    const pass = (now: number) =>
      dispatch(db, {
        now,
        admission: workspaceAdmission(db),
        itemRunners: () =>
          syncSteps(() => ({
            repository: "pmdroid/paws-app",
            agent: "claude",
            runners: [
              {
                id: owner,
                name: "owner",
                rejection: "no free capacity",
                code: "no_free_capacity",
                hostConfig: null,
              },
            ],
          })),
        issueVm: () => syncSteps(() => ({ wait: "Waiting for its issue VM" })),
      });
    const overflows = () => lines.filter((line) => line.startsWith("scheduler overflow"));
    await pass(NOW);
    expect(overflows()).toEqual([
      `scheduler overflow item=${item} runner=owner capacity=1 work=0 helpers=0 reservations=0 pinned=0 fixKept=0 open=1 free=1 availability=full`,
    ]);
    await pass(NOW + 30_000);
    expect(overflows()).toHaveLength(1);
    await pass(NOW + 61_000);
    expect(overflows()).toHaveLength(2);
  } finally {
    restore();
    await close();
  }
});

const cases = [
  { name: "an unused awake VM is released for a free owner runner", ranWork: false, full: false },
  { name: "a VM that ran work is kept", ranWork: true, full: false },
  { name: "a VM running a helper is kept", ranWork: false, full: false, helper: true },
  { name: "a VM holding a checkout is kept", ranWork: false, full: false, checkout: true },
  { name: "a full owner runner keeps the VM", ranWork: false, full: true },
];

test.each(cases)("$name", async ({ ranWork, full, helper, checkout }) => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    const vmRunner = await pair("paws-iv-a", 1, null);
    if (full) {
      await queue("busy");
      expect(await pass()).toEqual(["busy"]);
    }
    await queue("a");
    const vmId = await db.run(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "a",
        provider: "boat",
        now: NOW,
      });
      yield* updateLiveIssueVmStateSteps(q, { id, state: "awake", now: NOW });
      yield* q.exec(
        q.orm.update(q.t.issueVm).set({ runnerId: vmRunner }).where(eq(q.t.issueVm.id, id)),
      );
      return id;
    });
    if (ranWork) {
      const run = await insertRun(db, { itemId: "a", now: NOW - 120_000, status: "ended" });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: run.id,
          runnerId: vmRunner,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: "command-1",
          leaseUntil: NOW - 60_000,
          endedAt: NOW - 60_000,
        }),
      );
    }
    if (helper)
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerHelper).values({
          id: "helper-1",
          runnerId: vmRunner,
          workspaceId: workspace.id,
          sessionGeneration: 0,
          runnerFence: 0,
          envelope: {},
          expiresAt: NOW + 60_000,
          purpose: "repository_summary",
        }),
      );
    if (checkout)
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerRepositoryCommand).values({
          id: "checkout-1",
          runnerId: vmRunner,
          itemId: "a",
          payload: "{}",
          state: "pending",
          expiresAt: NOW + 60_000,
          createdAt: NOW - 60_000,
        }),
      );
    function* verdicts(q: Q, itemId: string) {
      const live = itemId === "a" && hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId));
      const result: ItemRunnerVerdicts = {
        repository: "pmdroid/paws-app",
        agent: "claude",
        runners: [
          live
            ? {
                id: owner,
                name: "owner",
                rejection: "the item runs only in its own issue VM",
                code: "other",
                hostConfig: null,
              }
            : { id: owner, name: "owner", rejection: null, hostConfig: null },
          ...(live ? [{ id: vmRunner, name: "paws-iv-a", rejection: null, hostConfig: null }] : []),
        ],
      };
      return result;
    }
    function pass() {
      return dispatch(db, {
        now: NOW,
        admission: workspaceAdmission(db),
        itemRunners: verdicts,
        issueVm: function* (q, itemId) {
          const vm = yield* latestItemIssueVmSteps(q, itemId);
          return hasLiveIssueVm(vm) ? { runnerId: vm!.runnerId! } : { wait: "Creating a VM" };
        },
      });
    }
    expect(await pass()).toEqual(["a"]);
    const kept = ranWork || full || helper === true || checkout === true;
    const vm = await db.run((q) => latestItemIssueVmSteps(q, "a"));
    expect(vm?.id ?? null).toBe(kept ? vmId : null);
    const slots = await db.run((q) => schedulerRunnerSlotsSteps(q, NOW));
    expect(slots.find((row) => row.itemId === "a")?.runnerId).toBe(kept ? vmRunner : owner);
    expect(lines.filter((line) => line.startsWith("issue_vm_released"))).toEqual(
      kept ? [] : [`issue_vm_released vm=${vmId} item=a reason=owner_runner_free`],
    );
  } finally {
    restore();
    await close();
  }
});

test("one free owner slot releases only one of two unused VMs", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    const vmRunners = new Map<string, string>();
    for (const itemId of ["a", "b"]) {
      const vmRunner = await pair(`paws-iv-${itemId}`, 1, null);
      vmRunners.set(itemId, vmRunner);
      await queue(itemId);
      await db.run(function* (q) {
        const id = yield* insertIssueVmSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId,
          provider: "boat",
          now: NOW,
        });
        yield* updateLiveIssueVmStateSteps(q, { id, state: "awake", now: NOW });
        yield* q.exec(
          q.orm.update(q.t.issueVm).set({ runnerId: vmRunner }).where(eq(q.t.issueVm.id, id)),
        );
      });
    }
    function* verdicts(q: Q, itemId: string) {
      const live = hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId));
      const result: ItemRunnerVerdicts = {
        repository: "pmdroid/paws-app",
        agent: "claude",
        runners: live
          ? [
              {
                id: vmRunners.get(itemId)!,
                name: `paws-iv-${itemId}`,
                rejection: null,
                hostConfig: null,
              },
            ]
          : [{ id: owner, name: "owner", rejection: null, hostConfig: null }],
      };
      return result;
    }
    const admitted = await dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: verdicts,
      issueVm: function* (q, itemId) {
        const vm = yield* latestItemIssueVmSteps(q, itemId);
        return hasLiveIssueVm(vm) ? { runnerId: vm!.runnerId! } : { wait: "Creating a VM" };
      },
    });
    expect(admitted.toSorted()).toEqual(["a", "b"]);
    expect(lines.filter((line) => line.startsWith("issue_vm_released"))).toHaveLength(1);
    const slots = await db.run((q) => schedulerRunnerSlotsSteps(q, NOW));
    expect(slots.filter((row) => row.runnerId === owner)).toHaveLength(1);
  } finally {
    restore();
    await close();
  }
});
