import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { WORK_ITEM_STATES } from "../src/core";
import { PHASE_KINDS as CONTRACT_KINDS } from "../src/dashboard/src/contract";
import {
  beginItemPhaseObservationSteps,
  endItemPhaseObservationSteps,
  itemPhaseObservationsSteps,
  saveItemHolds,
  syncSteps,
  type Db,
  type ItemRunnerVerdictsOutcome,
  type Q,
} from "../src/db";
import { PHASE_KINDS, currentPhasesForItemsSteps, type PhaseAudience } from "../src/item-phase";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function world() {
  const { db, close } = await tempStore();
  closeStores.push(close);
  const fixture = await workspaceWithRunners(db);
  const dashboard: PhaseAudience = {
    kind: "dashboard",
    workspaceId: fixture.workspace.id,
    runnerNames: "all",
    issues: "all",
    accessDetail: true,
  };
  const linear: PhaseAudience = { kind: "linear", workspaceId: fixture.workspace.id };
  const read = async (ids: string[], audience: PhaseAudience = dashboard, now = NOW) =>
    db.run((q) => currentPhasesForItemsSteps(q, ids, now, audience));
  const phase = async (id: string, audience: PhaseAudience = dashboard, now = NOW) =>
    (await read([id], audience, now)).get(id)?.currentPhase;
  return { db, ...fixture, dashboard, linear, read, phase };
}

function setState(db: Db, id: string, state: string) {
  return seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
}

const iso = (at: number) => new Date(at).toISOString();

test("each lifecycle state has its coarse phase and working states need a live job", async () => {
  const { db, queue, phase } = await world();
  expect([...PHASE_KINDS]).toEqual([...CONTRACT_KINDS]);
  const kinds: Record<string, [string, string]> = {};
  for (const state of WORK_ITEM_STATES) {
    await queue(state);
    await setState(db, state, state);
    const found = (await phase(state))!;
    kinds[state] = [found.code, found.kind];
    expect(found.text).not.toMatch(/\d+ ?(s|min)\b/);
  }
  expect(kinds).toEqual({
    planning: ["planning", "inactive"],
    queued: ["queued", "waiting"],
    running: ["no_activity", "unknown"],
    paused: ["paused", "inactive"],
    awaiting_input: ["awaiting_input", "attention"],
    recovering: ["no_activity", "unknown"],
    verifying: ["no_activity", "unknown"],
    failed: ["failed", "attention"],
    merge_queue: ["no_activity", "unknown"],
    manual: ["manual", "inactive"],
    completed: ["completed", "inactive"],
    merged: ["merged", "inactive"],
    cancelled: ["cancelled", "inactive"],
  });
  expect(await phase("running")).toEqual({
    code: "no_activity",
    text: "No current activity reported",
    kind: "unknown",
    since: null,
    lastSignalAt: iso(NOW),
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.job).values({
      queue: "item.start",
      payload: { itemId: "running" },
      runAt: NOW,
      status: "running",
      lockedUntil: NOW + 60_000,
      createdAt: NOW,
    }),
  );
  expect(await phase("running")).toMatchObject({
    code: "running",
    text: "Running",
    kind: "working",
  });
  expect(await phase("failed")).toMatchObject({ text: "Work stopped" });
});

test("a blocked hold names only visible blockers, and Linear gets none", async () => {
  const { db, queue, phase, dashboard, linear } = await world();
  await queue("held");
  await saveItemHolds(
    db,
    [{ itemId: "held", reason: "blocked", blockers: ["PAS-1", "PAS-2"] }],
    NOW - 5_000,
  );
  expect(await phase("held")).toEqual({
    code: "blocked",
    text: "Blocked by PAS-1 and PAS-2",
    kind: "waiting",
    since: iso(NOW - 5_000),
    lastSignalAt: iso(NOW - 5_000),
  });
  expect((await phase("held", { ...dashboard, issues: new Set(["PAS-2"]) }))?.text).toBe(
    "Blocked by PAS-2 and another issue",
  );
  expect((await phase("held", linear))?.text).toBe("Blocked by 2 other issues");
});

test("a pinned slot keeps pinnedSince across reads and admit passes", async () => {
  const { db, queue, pair, phase, linear } = await world();
  const runnerId = await pair("hetzner-02", 1, [REPOSITORY]);
  await queue("pinned");
  const pass = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: () =>
        syncSteps(() => ({
          repository: REPOSITORY,
          agent: "claude",
          runners: [{ id: runnerId, name: "hetzner-02", rejection: "busy", hostConfig: null }],
          placementPinnedRunnerId: runnerId,
        })),
    });
  await pass(NOW);
  await pass(NOW + 60_000);
  const found = await phase("pinned", undefined, NOW + 120_000);
  expect(found).toMatchObject({
    code: "pinned_slot",
    text: "Waiting for a slot on hetzner-02, where the session runs",
    since: iso(NOW),
  });
  expect(await phase("pinned", undefined, NOW + 120_000)).toEqual(found);
  expect((await phase("pinned", linear))?.text).toBe(
    "Waiting for a slot on the runner, where the session runs",
  );
});

test("a missing verdict through admit stores a placement observation", async () => {
  const { db, queue, pair, pass, phase, linear } = await world();
  await queue("waiting");
  let outcome: ItemRunnerVerdictsOutcome = { missing: "vm_intake", vmDetail: "Booting VM" };
  const admit = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: () => syncSteps(() => outcome),
    });
  const rows = () => db.run((q) => itemPhaseObservationsSteps(q, ["waiting"]));
  await admit(NOW);
  expect(await rows()).toMatchObject([{ source: "placement", code: "vm_intake", startedAt: NOW }]);
  expect(await phase("waiting")).toMatchObject({
    code: "runner_wait",
    text: "Booting VM",
    since: iso(NOW),
  });
  expect((await phase("waiting", linear))?.text).toBe("Waiting for issue VM admission");
  outcome = { missing: "vm_intake", vmDetail: "VM is starting" };
  await admit(NOW + 1_000);
  expect(await rows()).toMatchObject([{ startedAt: NOW, lastSignalAt: NOW + 1_000 }]);
  const bump = (by: number) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ version: sql`${q.t.workItem.version} + ${by}` })
        .where(eq(q.t.workItem.id, "waiting")),
    );
  await bump(1);
  expect((await phase("waiting", linear))?.text).toBe("Waiting for a runner");
  await bump(-1);
  outcome = { missing: "access_pending", access: "repository" };
  await admit(NOW + 2_000);
  await admit(NOW + 3_000);
  expect(await rows()).toMatchObject([{ code: "access_pending", startedAt: NOW + 2_000 }]);
  await pair("agentbox", 1, [REPOSITORY]);
  await pass();
  expect(await rows()).toEqual([]);
});

test("the queue position counts the items ahead", async () => {
  const { db, queue, phase } = await world();
  await queue("third");
  await seed(db, (q) =>
    q.orm
      .insert(q.t.queuePosition)
      .values({ itemId: "third", position: 3, busySlots: 1, totalSlots: 1, updatedAt: NOW }),
  );
  expect((await phase("third"))?.text).toBe("Waiting for a runner (2 items ahead)");
});

test("reads skip other workspaces and use the same queries for 1 or 20 items", async () => {
  const { db, queue, read, dashboard } = await world();
  const ids = Array.from({ length: 20 }, (_, index) => `item-${index}`);
  for (const id of ids) await queue(id);
  await saveItemHolds(
    db,
    [{ itemId: "item-3", reason: "slot", blockers: ["full"], pinnedRunnerId: "r" }],
    NOW,
  );
  await queue("foreign");
  await seed(db, (q) =>
    q.orm
      .update(q.t.linearSession)
      .set({ organizationId: "other-org" })
      .where(eq(q.t.linearSession.sessionId, "session-foreign")),
  );
  expect((await read(["foreign", "item-0"])).has("foreign")).toBe(false);
  const count = async (items: string[]) => {
    const seen = { reads: 0, writes: 0 };
    await db.run((q) => {
      const counted: Q = {
        ...q,
        all: (query) => (seen.reads++, q.all(query)),
        one: (query) => (seen.reads++, q.one(query)),
        exec: (query) => (seen.writes++, q.exec(query)),
      };
      return currentPhasesForItemsSteps(counted, items, NOW, dashboard);
    });
    return seen;
  };
  const one = await count(ids.slice(0, 1));
  expect(await count(ids)).toEqual(one);
  expect(one.writes).toBe(0);
});

test("ending an old operation leaves the newer one", async () => {
  const { db, queue } = await world();
  await queue("item");
  const begin = (code: string, now: number) => (q: Q) =>
    beginItemPhaseObservationSteps(q, {
      itemId: "item",
      source: "start",
      code,
      itemVersion: 1,
      context: {},
      now,
    });
  const first = await db.transaction(begin("cloning", NOW));
  const second = await db.transaction(begin("installing", NOW + 1));
  await db.transaction((q) => endItemPhaseObservationSteps(q, "item", first));
  expect(await db.run((q) => itemPhaseObservationsSteps(q, ["item"]))).toMatchObject([
    { operationId: second, code: "installing", startedAt: NOW + 1 },
  ]);
});
