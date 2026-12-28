import { rmSync } from "node:fs";
import { tempHome, withHomeStore } from "../../../test/helpers";
import { expect, test } from "bun:test";
import { WORK_ITEM_STATES, decideStartup, type Checkpoint } from "../../../src/core";
import { ISSUE_VM_STATES, type Db } from "../../../src/db";
import {
  createIssueVmSweep,
  itemIssueVmStatusSteps,
  type IssueVmPhase,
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
      { matches: recoveryAttempts > 0 && (sinceResumeMs ?? 0) < 1800000 },
      {
        matches: verify && checkpoint?.phase === "verifying" && !!checkpoint.wipCommit,
        extra: { resumed: true },
      },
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

test("two sweeps preserve work and reconcile VM demand across every stored state and absent VM", async () => {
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
      );
    });
    for (const pass of [1, 2])
      await withHomeStore(home, async (db) => {
        const sweep = createIssueVmSweep(db, { drivers: {}, now: () => now });
        try {
          await sweep();
        } finally {
          await sweep.stop();
        }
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
          expect(records.get(id), label).toEqual({ id, state: vm, want: requested });
        }
      });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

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
      const wait = id === "waiting" ? "Waiting for a VM host" : undefined;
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
