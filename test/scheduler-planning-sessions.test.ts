import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  insertRun,
  listJobs,
  listItemHolds,
  putWorkspaceUser,
  runnerTaskSlotsSteps,
  saveTaskModeSteps,
  syncSteps,
  syncWorkspaceMember,
  type Db,
  type Q,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch, PLANNING_PLACES } from "../src/scheduler";
import { workspaceId } from "../src/workspace";
import { workspaceAdmission } from "./fake-workspace";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

async function fixture(db: Db) {
  const base = await workspaceWithRunners(db);
  const planning = async (id: string) => {
    await base.queue(id);
    await db.run((q) => saveTaskModeSteps(q, id, "plan", 0, false, "project"));
  };
  let command = 0;
  const busy = async (id: string, runnerId: string, plan: boolean) => {
    await (plan ? planning(id) : base.queue(id));
    const run = await insertRun(db, { itemId: id, now: NOW, status: "active" });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId,
        workspaceId: base.workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: `command-${(command += 1)}`,
        leaseUntil: NOW + 600_000,
      }),
    );
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, id)),
    );
  };
  const requested: string[] = [];
  const pass = () =>
    dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: (q: Q, itemId: string) =>
        itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", now: NOW }),
      issueVm: (_q: Q, itemId: string, options?: { create?: boolean }) =>
        syncSteps(() => {
          if (options?.create !== false) requested.push(itemId);
          return { wait: "Waiting for its issue VM" };
        }),
    });
  const hold = async (itemId: string) =>
    (await listItemHolds(db)).find((entry) => entry.itemId === itemId)?.blockers;
  const used = async (runnerId: string) =>
    (await db.run((q) => runnerTaskSlotsSteps(q, NOW, NOW - 60_000))).find(
      (row) => row.id === runnerId,
    )?.used;
  return { ...base, planning, busy, pass, requested, hold, used };
}

const offline = (db: Db, runnerId: string) =>
  seed(db, (q) =>
    q.orm.update(q.t.runner).set({ lastSeenAt: 0 }).where(eq(q.t.runner.id, runnerId)),
  );

test("a planning item starts on the owner's only runner while code items fill every slot", async () => {
  const { db, close } = await tempStore();
  try {
    const f = await fixture(db);
    const runner = await f.pair("owner", 2, null);
    await f.busy("code-1", runner, false);
    await f.busy("code-2", runner, false);
    await f.planning("plan");
    await f.queue("code-3");
    expect(await f.pass()).toEqual(["plan"]);
    expect(f.requested).toEqual(["code-3"]);
  } finally {
    await close();
  }
});

test("a planning item waits for an owner runner to come online and never asks for an issue VM", async () => {
  const { db, close } = await tempStore();
  try {
    const f = await fixture(db);
    await offline(db, await f.pair("owner", 1, null));
    await f.planning("plan");
    expect(await f.pass()).toEqual([]);
    expect(f.requested).toEqual([]);
    expect(await f.hold("plan")).toEqual(["Waiting for one of your runners to come online"]);
  } finally {
    await close();
  }
});

test("another member's idle runner and issue VM runners are never chosen for a planning item", async () => {
  const { db, close } = await tempStore();
  try {
    const f = await fixture(db);
    await offline(db, await f.pair("owner", 1, null));
    const vm = await f.pair("issue-vm", 1, null);
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, vm)),
    );
    const other = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: "other",
      name: "Other",
      email: "other@example.invalid",
    });
    await syncWorkspaceMember(db, {
      workspaceId: f.workspace.id,
      userId: other,
      role: "admin",
      active: true,
      teamIds: ["team"],
      now: NOW,
    });
    const idle = workspaceId();
    await seed(db, (q) =>
      q.orm.insert(q.t.runner).values({
        id: idle,
        workspaceId: f.workspace.id,
        ownerUserId: other,
        name: "other",
        status: "active",
        createdAt: NOW,
        lastSeenAt: NOW,
      }),
    );
    await bindFixtureAccounts(db, idle);
    await f.planning("plan");
    expect(await f.pass()).toEqual([]);
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.start)).toEqual([]);
    expect(await f.hold("plan")).toEqual(["Waiting for one of your runners to come online"]);
  } finally {
    await close();
  }
});

test("with four planning sessions on a runner the fifth waits for a planning place", async () => {
  const { db, close } = await tempStore();
  try {
    const f = await fixture(db);
    const runner = await f.pair("owner", 1, null);
    expect(PLANNING_PLACES).toBe(4);
    for (let index = 1; index <= PLANNING_PLACES; index += 1)
      await f.busy(`plan-${index}`, runner, true);
    await f.planning("plan-5");
    expect(await f.pass()).toEqual([]);
    expect(f.requested).toEqual([]);
    expect(await f.hold("plan-5")).toEqual(["Waiting for a free planning place on owner"]);
  } finally {
    await close();
  }
});

test("planning sessions neither take nor free a code slot on the same runner", async () => {
  const { db, close } = await tempStore();
  try {
    const f = await fixture(db);
    const runner = await f.pair("owner", 2, null);
    await f.busy("code-1", runner, false);
    await f.busy("plan-1", runner, true);
    expect(await f.used(runner)).toBe(1);
    await f.queue("code-2");
    await f.queue("code-3");
    await f.planning("plan-2");
    expect((await f.pass()).sort()).toEqual(["code-2", "plan-2"]);
    expect(f.requested).toEqual(["code-3"]);
    expect(await f.used(runner)).toBe(1);
  } finally {
    await close();
  }
});
