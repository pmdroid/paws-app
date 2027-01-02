import { rmSync } from "node:fs";
import { tempHome, withHomeStore } from "../../../test/helpers";
import { expect, test } from "bun:test";
import { WORK_ITEM_STATES, decideStartup, type Checkpoint } from "../../../src/core";
import { ISSUE_VM_STATES, type Db } from "../../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  itemIssueVmStatusSteps,
  type IssueVmPhase,
  type IssueVmDrivers,
} from "../../../src/issue-vm";
import { deepStrictEqual } from "node:assert";
import { seed, withoutForeignKeys } from "../../../test/pglite-fixtures";
import { matrixTable } from "../../../test/workflow-matrix";

function* startupInputs() {
  const checkpoints: (Checkpoint | null)[] = [
    null,
    { phase: "running" },
    { phase: "running", wipCommit: "abc" },
    { phase: "awaiting_input" },
    { phase: "verifying", wipCommit: "abc" },
    { phase: "verifying", wipCommit: "" },
    { phase: "verifying" },
    { phase: "merge_queue" },
  ];
  const flags = [false, true];
  for (const itemState of WORK_ITEM_STATES)
    for (const checkpoint of checkpoints)
      for (const runnerHoldsWork of flags)
        for (const runActive of flags)
          for (const mergeCallInFlight of flags)
            for (const recoveryAttempts of [0, 1, 2])
              for (const sinceResumeMs of [undefined, 1799999, 1800000, 1800001]) {
                yield {
                  itemState,
                  checkpoint,
                  runnerHoldsWork,
                  runActive,
                  mergeCallInFlight,
                  recoveryAttempts,
                  sinceResumeMs,
                };
              }
}

test("restart decisions match all ordered rules across checkpoint and retry boundaries", () => {
  const rules = matrixTable("Condition").map((row) => row[1]);
  const used = new Set<number>();
  let evaluated = 0;
  for (const input of startupInputs()) {
    const {
      itemState,
      checkpoint,
      runnerHoldsWork,
      runActive,
      mergeCallInFlight,
      recoveryAttempts,
      sinceResumeMs,
    } = input;
    const merge = itemState === "merge_queue";
    const verify = itemState === "verifying";
    const resume = { freshSession: true, checkpoint };
    const cases = [
      {
        matches: !["running", "recovering", "verifying", "merge_queue"].includes(itemState),
      },
      { matches: merge && !runActive, extra: { mergeCallInFlight } },
      { matches: merge || checkpoint?.phase === "merge_queue" },
      { matches: runnerHoldsWork && verify },
      { matches: runnerHoldsWork, extra: { ...resume, reattach: true } },
      {
        matches: verify && checkpoint?.phase === "verifying" && !!checkpoint.wipCommit,
        extra: { resumed: true },
      },
      { matches: recoveryAttempts > 0 && (sinceResumeMs ?? 0) < 1800000 },
      { matches: true, extra: resume },
    ];
    const rule = cases.findIndex((c) => c.matches);
    used.add(rule);
    evaluated++;
    deepStrictEqual(
      decideStartup(input),
      { type: rules[rule], ...cases[rule]?.extra },
      JSON.stringify(input),
    );
  }
  expect(evaluated).toBe(10_752);
  expect(used.size).toBe(rules.length);
});

const now = 1_000_000;

function workRow(id: string, state: string) {
  return {
    id,
    delegationId: id,
    linearIssueId: id,
    linearIdentifier: id,
    title: id,
    state,
    branchName: "paws/" + id,
    position: 0,
    createdAt: 0,
  };
}

function machineRow(id: string, state: string, want: string) {
  return {
    id,
    itemId: id,
    workspaceId: "local",
    memberUserId: "owner",
    provider: "host",
    state,
    want,
    stateAt: now,
    createdAt: now,
  };
}

async function sweepAt(db: Db, drivers: IssueVmDrivers, at: number) {
  const sweep = createIssueVmSweep(db, { drivers, now: () => at });
  try {
    await sweep();
  } finally {
    await sweep.stop();
  }
}

test("every work and VM state survives provider loss, reconnection and repeated sweeps", async () => {
  const home = tempHome();
  const pairs = WORK_ITEM_STATES.flatMap((work) =>
    [null, ...ISSUE_VM_STATES].flatMap((vm) =>
      (["awake", "asleep"] as const).map((want) => ({
        id: [work, vm ?? "none", want].join("-"),
        work,
        vm,
        want,
      })),
    ),
  );
  const driver = createFakeIssueVmDriver();
  for (const { id, vm, want } of pairs) {
    if (vm === "awake" || (vm === "unknown" && want === "awake")) driver.vms.set(id, "on");
    if (
      vm === "asleep" ||
      vm === "failed" ||
      vm === "deleting" ||
      (vm === "unknown" && want === "asleep")
    )
      driver.vms.set(id, "off");
  }
  const restored = now + 60_001;
  try {
    await withHomeStore(home, async (db) => {
      await withoutForeignKeys(db);
      const items = pairs.map(({ id, work }) => workRow(id, work));
      const vms = pairs.flatMap(({ id, vm, want }) =>
        vm === null ? [] : [machineRow(id, vm, want)],
      );
      await seed(
        db,
        (q) => q.orm.insert(q.t.workItem).values(items),
        (q) => q.orm.insert(q.t.issueVm).values(vms),
        (q) =>
          q.orm
            .insert(q.t.issueVmAwake)
            .values(
              pairs
                .filter((p) => p.vm === "awake")
                .map(({ id }) => ({ id, issueVmId: id, startedAt: now })),
            ),
      );
    });
    for (const pass of [1, 2, 3, 4])
      await withHomeStore(home, async (db) => {
        const online = pass >= 3;
        await sweepAt(db, online ? { host: driver } : {}, online ? restored : now);
        const items = await db.run((q) =>
          q.all(
            q.orm.select({ id: q.t.workItem.id, state: q.t.workItem.state }).from(q.t.workItem),
          ),
        );
        const machines = await db.run((q) =>
          q.all(
            q.orm
              .select({ id: q.t.issueVm.id, state: q.t.issueVm.state, want: q.t.issueVm.want })
              .from(q.t.issueVm),
          ),
        );
        const intervals = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
        const states = new Map(items.map((row) => [row.id, row.state]));
        const records = new Map(machines.map((row) => [row.id, row]));
        expect(records.size).toBe(pairs.filter((p) => p.vm !== null).length);
        for (const { id, work, vm, want } of pairs) {
          const label = "sweep " + pass + " " + id;
          expect(states.get(id), label).toBe(work);
          if (!vm) {
            expect(records.has(id), label).toBe(false);
            continue;
          }
          const live = ["creating", "awake", "asleep", "unknown"].includes(vm);
          const requested =
            !live || work === "queued"
              ? want
              : ["running", "verifying", "recovering"].includes(work)
                ? "awake"
                : "asleep";
          const discard = vm === "creating" && requested === "asleep";
          const finished = ["completed", "merged", "cancelled", "failed"].includes(work);
          const deleteSleeping =
            finished && (vm === "asleep" || (pass === 4 && (vm === "awake" || vm === "unknown")));
          const state = !online
            ? vm
            : discard || deleteSleeping || vm === "deleting"
              ? "deleted"
              : live
                ? requested
                : vm;
          expect(records.get(id), label).toEqual({ id, state, want: requested });
          if (!online) continue;
          const observed = vm === "unknown" ? want : vm;
          const ops: (typeof driver.calls)[number]["op"][] = [];
          if ((vm === "awake" || vm === "unknown") && requested === "asleep") ops.push("reconcile");
          if (vm === "unknown") ops.push("reconcile");
          if (vm === "failed" || vm === "deleting") ops.push("delete");
          if (vm === "creating" && !discard) ops.push("create");
          if (observed === "awake" && requested === "asleep") ops.push("sleep");
          if (observed === "asleep" && requested === "awake") ops.push("wake");
          if (deleteSleeping) ops.push("delete");
          expect(
            driver.calls.filter((c) => c.name === id).map((c) => c.op),
            label,
          ).toEqual(ops);
          expect(driver.vms.get(id), label).toBe(
            state === "awake" ? "on" : state === "asleep" ? "off" : undefined,
          );
          expect(
            intervals.filter((i) => i.issueVmId === id && i.endedAt === null),
            label,
          ).toHaveLength(state === "awake" ? 1 : 0);
        }
      });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

test("reopening a claimed VM operation waits for expiry and reconciles lost replies once", async () => {
  const home = tempHome();
  const driver = createFakeIssueVmDriver();
  const deadlineAt = now + 10_000;
  const cases = [
    {
      id: "create",
      state: "creating",
      want: "awake",
      power: "on",
      result: "failed",
      calls: ["reconcile", "delete"],
    },
    {
      id: "wake",
      state: "asleep",
      want: "awake",
      power: "on",
      result: "failed",
      calls: ["reconcile", "delete"],
    },
    {
      id: "sleep",
      state: "awake",
      want: "asleep",
      power: "off",
      result: "asleep",
      calls: ["reconcile"],
    },
    {
      id: "delete",
      state: "deleting",
      want: "asleep",
      power: null,
      result: "deleted",
      calls: ["delete"],
    },
  ] as const;
  try {
    await withHomeStore(home, async (db) => {
      await withoutForeignKeys(db);
      const vms = cases.map(({ id, state, want, power }) => {
        if (power) driver.vms.set(id, power);
        return {
          ...machineRow(id, state, want),
          generation: 3,
          operation: id === "delete" ? null : id,
          deadlineAt,
        };
      });
      await seed(
        db,
        (q) => q.orm.insert(q.t.workItem).values(cases.map(({ id }) => workRow(id, "queued"))),
        (q) => q.orm.insert(q.t.issueVm).values(vms),
        (q) =>
          q.orm
            .insert(q.t.issueVmAwake)
            .values({ id: "sleep", issueVmId: "sleep", startedAt: now }),
      );
    });
    for (const at of [deadlineAt - 1, deadlineAt + 1, deadlineAt + 120_000]) {
      await withHomeStore(home, async (db) => {
        await sweepAt(db, { host: driver }, at);
        const claimed = at < deadlineAt;
        const machines = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
        for (const { id, state, result, calls, power } of cases) {
          const row = machines.find((vm) => vm.id === id);
          expect(row?.state, id).toBe(claimed ? state : result);
          expect(row?.operation, id).toBe(claimed && id !== "delete" ? id : null);
          expect(
            driver.calls.filter((c) => c.name === id).map((c) => c.op),
            id,
          ).toEqual(claimed ? [] : [...calls]);
          expect(driver.vms.get(id), id).toBe(
            claimed ? (power ?? undefined) : id === "sleep" ? "off" : undefined,
          );
          if (!claimed && result === "failed") expect(row?.deletedAt, id).toBe(deadlineAt + 1);
        }
        const intervals = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
        expect(intervals).toHaveLength(1);
        expect(intervals[0]?.endedAt).toBe(claimed ? null : deadlineAt + 1);
      });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

test.each([
  { op: "create", state: "creating", want: "awake", result: "failed", retry: "delete" },
  { op: "wake", state: "asleep", want: "awake", result: "awake", retry: "wake" },
  { op: "sleep", state: "awake", want: "asleep", result: "asleep", retry: "sleep" },
  { op: "delete", state: "deleting", want: "asleep", result: "deleted", retry: null },
] as const)(
  "a $op claim lost before the provider acted survives a failed first check",
  async ({ op, state, want, result, retry }) => {
    const home = tempHome();
    const driver = createFakeIssueVmDriver();
    const deadlineAt = now + 10_000;
    const restored = deadlineAt + 60_001;
    const operation = op === "delete" ? null : op;
    const check = op === "delete" ? "delete" : "reconcile";
    const power = op === "wake" ? "off" : op === "create" ? undefined : "on";
    if (power) driver.vms.set(op, power);
    driver.aroundNext(check, async () => {
      throw new Error("provider unavailable");
    });
    try {
      await withHomeStore(home, async (db) => {
        await withoutForeignKeys(db);
        await seed(
          db,
          (q) => q.orm.insert(q.t.workItem).values(workRow(op, "queued")),
          (q) =>
            q.orm
              .insert(q.t.issueVm)
              .values({ ...machineRow(op, state, want), generation: 3, operation, deadlineAt }),
        );
        if (op === "sleep")
          await seed(db, (q) =>
            q.orm.insert(q.t.issueVmAwake).values({ id: op, issueVmId: op, startedAt: now }),
          );
      });
      for (const at of [deadlineAt - 1, deadlineAt, restored, restored + 60_000]) {
        await withHomeStore(home, async (db) => {
          await sweepAt(db, { host: driver }, at);
          const [item] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
          const [vm] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
          const usage = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
          const calls = driver.calls.map((c) => c.op);
          expect(item).toMatchObject({ id: op, state: "queued" });
          if (at < restored) {
            expect(calls).toEqual(at < deadlineAt ? [] : [check]);
            expect(vm).toMatchObject({
              state: at < deadlineAt || op === "delete" ? state : "unknown",
              operation,
            });
            expect(driver.vms.get(op)).toBe(power);
          } else {
            const expected: typeof calls = op === "sleep" ? [check, check, check] : [check, check];
            expect(calls).toEqual(retry ? [...expected, retry] : expected);
            expect(vm).toMatchObject({ state: result, operation: null });
            if (result === "deleted" || result === "failed") expect(vm?.deletedAt).toBe(restored);
            expect(driver.vms.get(op)).toBe(
              result === "awake" ? "on" : result === "asleep" ? "off" : undefined,
            );
          }
          const intervals = usage.map(({ startedAt, endedAt }) => [startedAt, endedAt]);
          if (op === "sleep") expect(intervals).toEqual([[now, at < restored ? null : restored]]);
          else if (op === "wake" && at >= restored) expect(intervals).toEqual([[restored, null]]);
          else expect(intervals).toEqual([]);
        });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);

test("all 15 issue VM phases survive reopening the store and reject stale progress", async () => {
  const home = tempHome();
  const phases = {
    waiting: null,
    requested: ["creating", "create"],
    creating: ["creating", "create", "allocating"],
    securing: ["creating", "create", "securing_network"],
    booting: ["creating", "create", "booting"],
    packages: ["creating", "create", "installing_packages"],
    installing: ["creating", "create", "installing_runner"],
    connecting: ["creating", "create", "waiting_for_runner"],
    online: ["awake", null],
    ready: ["awake", null],
    waking: ["asleep", "wake"],
    sleeping: ["awake", "sleep"],
    asleep: ["asleep", null],
    failed: ["failed", null],
    removing: ["deleting", null],
  } satisfies Record<IssueVmPhase["phase"], [string, string | null, string?] | null>;
  const ids = Object.keys(phases) as (keyof typeof phases)[];
  const snapshot = async (db: Db) => {
    for (const id of ids) {
      const wait = id === "waiting" ? { wait: "Waiting for a VM host" } : undefined;
      const { phase } = await db.run((q) => itemIssueVmStatusSteps(q, id, now, wait));
      expect(phase?.phase, id).toBe(id);
    }
  };
  try {
    await withHomeStore(home, async (db) => {
      await withoutForeignKeys(db);
      const items = ids.map((id) => workRow(id, id === "ready" ? "running" : "queued"));
      const runners = ["online", "ready"].map((id) => ({
        id,
        workspaceId: "local",
        ownerUserId: "owner",
        name: id,
        isolation: "issue_vm",
        status: "active",
        createdAt: now,
        lastSeenAt: now,
      }));
      const vms = ids.flatMap((id) => {
        const fixture = phases[id];
        if (!fixture) return [];
        const [state, operation, stage] = fixture;
        return [
          {
            ...machineRow(id, state, id === "sleeping" || id === "asleep" ? "asleep" : "awake"),
            runnerId: id === "online" || id === "ready" ? id : null,
            operation,
            generation: 2,
            providerProgress: {
              generation: stage ? 2 : 1,
              operation: "create" as const,
              stage: stage ?? "installing_runner",
              at: now,
            },
          },
        ];
      });
      await seed(
        db,
        (q) => q.orm.insert(q.t.workItem).values(items),
        (q) => q.orm.insert(q.t.runner).values(runners),
        (q) => q.orm.insert(q.t.issueVm).values(vms),
      );
      await snapshot(db);
    });
    await withHomeStore(home, async (db) => {
      await snapshot(db);
      await seed(db, (q) => q.orm.update(q.t.issueVm).set({ generation: 3 }));
      for (const id of ids.filter((name) => phases[name]?.[2])) {
        const { phase } = await db.run((q) => itemIssueVmStatusSteps(q, id, now));
        expect(phase?.phase, id).toBe("requested");
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
