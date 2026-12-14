import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND, WORK_ITEM_STATES as STATES } from "../src/core";
import {
  beginItemPhaseObservationSteps,
  endItemPhaseObservationSteps,
  itemPhaseOperation,
  type Db,
  type Q,
} from "../src/db";
import { currentPhasesForItemsSteps, type PhaseAudience } from "../src/item-phase";
import { json, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { queriesDuring } from "./query-log";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function fixture() {
  const { db, close } = await tempStore();
  closeStores.push(close);
  const setup = await workspaceWithRunners(db);
  const runnerId = await setup.pair("hetzner-01", 2, [REPOSITORY]);
  const dashboard: PhaseAudience = {
    kind: "dashboard",
    workspaceId: setup.workspace.id,
    runnerNames: "all",
    issues: "all",
    accessDetail: true,
  };
  const linear: PhaseAudience = { kind: "linear", workspaceId: setup.workspace.id };
  const read = async (itemId: string, now = NOW, audience: PhaseAudience = dashboard) =>
    (await db.run((q) => currentPhasesForItemsSteps(q, [{ id: itemId }], now, audience))).get(
      itemId,
    );
  return { db, ...setup, runnerId, dashboard, linear, read };
}

function* enterSteps(q: Q, itemId: string, state: string, at: number, event = "fixture") {
  const { workItem, workItemEvent } = q.t;
  const item = yield* q.one(
    q.orm.select({ version: workItem.version }).from(workItem).where(eq(workItem.id, itemId)),
  );
  const version = item!.version + 1;
  yield* q.exec(q.orm.update(workItem).set({ state, version }).where(eq(workItem.id, itemId)));
  yield* q.exec(
    q.orm.insert(workItemEvent).values({
      itemId,
      version,
      at,
      fromState: "queued",
      toState: state,
      event,
    }),
  );
}

const claimedStart = (db: Db, itemId: string, until: number) => (q: Q) =>
  q.orm.insert(q.t.job).values({
    queue: JOB_KIND.start,
    payload: json(db, { itemId }),
    runAt: 0,
    createdAt: 0,
    status: "running",
    lockedUntil: until,
    lockedBy: "worker",
  });

test("every stored state has a phase and inactive states start at their state entry", async () => {
  const f = await fixture();
  const expected: Record<string, [string, string]> = {
    planning: ["planning", "inactive"],
    queued: ["queued", "waiting"],
    running: ["no_activity", "unknown"],
    paused: ["paused", "inactive"],
    awaiting_input: ["question", "attention"],
    recovering: ["recovering", "waiting"],
    verifying: ["no_activity", "unknown"],
    failed: ["failed", "attention"],
    merge_queue: ["merge_wait", "waiting"],
    manual: ["manual", "inactive"],
    completed: ["completed", "inactive"],
    merged: ["merged", "inactive"],
    cancelled: ["cancelled", "inactive"],
  };
  expect(Object.keys(expected).sort()).toEqual([...STATES].sort());
  for (const [index, state] of STATES.entries()) {
    const id = `item-${state}`;
    await f.queue(id);
    const at = NOW + index;
    if (state !== "queued") await f.db.transaction((q) => enterSteps(q, id, state, at));
    const phase = (await f.read(id))!.currentPhase;
    expect([phase.code, phase.kind], state).toEqual(expected[state]!);
    if (phase.kind === "inactive") expect(phase.since, state).toBe(new Date(at).toISOString());
    if (phase.kind === "unknown") {
      expect(phase.since, state).toBeNull();
      expect(phase.lastSignalAt, state).toBe(new Date(at).toISOString());
    }
  }
});

test("a held starting commit keeps its start while queued, then prompt and send advance in order", async () => {
  const f = await fixture();
  await f.queue("held");
  await seed(f.db, claimedStart(f.db, "held", NOW + 10_000_000));
  let clock = NOW;
  const operation = itemPhaseOperation(f.db, {
    itemId: "held",
    operationId: "01J0000000000000000000HELD",
    source: "start:implementer:run",
    code: "placement",
    now: () => clock,
  });
  await operation.begin();
  expect((await f.read("held", clock))!.currentPhase).toMatchObject({
    code: "placement",
    text: "Placing on a runner",
    kind: "working",
  });
  clock += 1_000;
  await operation.advance("start_commit", { runnerId: f.runnerId });
  const started = new Date(clock).toISOString();
  const first = (await f.read("held", clock))!;
  expect(first.currentPhase).toEqual({
    code: "start_commit",
    text: "Preparing starting commit",
    kind: "working",
    since: started,
    lastSignalAt: started,
  });
  clock += 1_953_000;
  expect(await operation.advance("start_commit", { runnerId: f.runnerId })).toBe(false);
  const later = (await f.read("held", clock))!;
  expect(later.currentPhase.since).toBe(started);
  expect(later.occurrence).toBe(first.occurrence);
  clock += 1;
  await operation.advance("prompt", { runnerId: f.runnerId });
  expect((await f.read("held", clock))!.currentPhase).toMatchObject({
    code: "prompt",
    text: "Preparing prompt",
    since: new Date(clock).toISOString(),
  });
  clock += 1;
  await operation.advance("issue", { runnerId: f.runnerId });
  expect((await f.read("held", clock))!.currentPhase.text).toBe("Sending work to hetzner-01");
  expect((await f.read("held", clock, f.linear))!.currentPhase.text).toBe(
    "Sending work to the runner",
  );
  await operation.end();
  await operation.end();
  expect((await f.read("held", clock))!.currentPhase.code).toBe("queued");
});

test("a start observation needs a live job, the current version and the current run", async () => {
  const f = await fixture();
  await f.queue("stale");
  const begin = (operationId: string, runId: string | null = null) =>
    f.db.transaction((q) =>
      beginItemPhaseObservationSteps(q, {
        itemId: "stale",
        operationId,
        source: `start:implementer:${operationId}`,
        code: "start_commit",
        runId,
        now: NOW,
      }),
    );
  await begin("01J000000000000000000000AA");
  expect((await f.read("stale"))!.currentPhase.code).toBe("queued");
  await seed(f.db, claimedStart(f.db, "stale", NOW + 60_000));
  expect((await f.read("stale"))!.currentPhase.code).toBe("start_commit");
  expect((await f.read("stale", NOW + 120_000))!.currentPhase.code).toBe("queued");
  await f.db.transaction((q) => enterSteps(q, "stale", "queued", NOW, "restart"));
  expect((await f.read("stale"))!.currentPhase.code).toBe("queued");
  await f.db.transaction((q) =>
    endItemPhaseObservationSteps(q, { itemId: "stale", operationId: "01J000000000000000000000AA" }),
  );
  await begin("01J000000000000000000000BB", "old-run");
  expect((await f.read("stale"))!.currentPhase.code).toBe("queued");
});

test("a new attempt of the same source replaces the old one and an old end never clears it", async () => {
  const f = await fixture();
  await f.queue("retry");
  await seed(f.db, claimedStart(f.db, "retry", NOW + 60_000));
  const begin = (operationId: string, now: number) =>
    f.db.transaction((q) =>
      beginItemPhaseObservationSteps(q, {
        itemId: "retry",
        operationId,
        source: "start:implementer:run",
        code: "placement",
        now,
      }),
    );
  await begin("01J000000000000000000000AA", NOW);
  await begin("01J000000000000000000000BB", NOW + 5);
  await f.db.transaction((q) =>
    endItemPhaseObservationSteps(q, { itemId: "retry", operationId: "01J000000000000000000000AA" }),
  );
  expect((await f.read("retry"))!.currentPhase).toMatchObject({
    code: "placement",
    since: new Date(NOW + 5).toISOString(),
  });
  const rows = await f.db.run((q) => q.all(q.orm.select().from(q.t.itemPhaseObservation)));
  expect(rows.map((row) => row.operationId)).toEqual(["01J000000000000000000000BB"]);
});

test("an open question wins in queued, and a queued one has no start yet", async () => {
  const f = await fixture();
  await f.queue("asks");
  const question = (status: string, kind: string, createdAt: number) => (q: Q) =>
    q.orm.insert(q.t.question).values({
      id: `question-${status}`,
      itemId: "asks",
      sessionId: `session-${status}`,
      kind,
      body: "Private question body",
      status,
      createdAt,
    });
  await seed(f.db, question("queued", "plan-approval", NOW - 50));
  expect((await f.read("asks"))!.currentPhase).toMatchObject({
    code: "question_queued",
    text: "Waiting to present plan approval",
    since: null,
  });
  await seed(f.db, question("open", "visual-review", NOW - 10));
  const phase = (await f.read("asks"))!.currentPhase;
  expect(phase).toMatchObject({
    code: "question",
    text: "Waiting for your answer · visual review",
    kind: "attention",
    since: new Date(NOW - 10).toISOString(),
  });
  expect(JSON.stringify(phase)).not.toContain("Private");
});

test("holds render by reason and the Linear audience hides names, issues and access detail", async () => {
  const f = await fixture();
  for (const id of ["blocked", "pinned", "access", "queue"]) await f.queue(id);
  await seed(
    f.db,
    (q) =>
      q.orm.insert(q.t.itemHold).values([
        { itemId: "blocked", reason: "blocked", blockers: json(f.db, ["PAS-1", "PAS-2"]) },
        {
          itemId: "pinned",
          reason: "slot",
          blockers: json(f.db, ["waiting for a free slot on hetzner-01"]),
          pinnedRunnerId: f.runnerId,
          pinnedSince: NOW - 1_320_000,
        },
        {
          itemId: "access",
          reason: "slot",
          blockers: json(f.db, ["Repository access required"]),
        },
        { itemId: "queue", reason: "slot", blockers: json(f.db, []) },
      ]),
    (q) =>
      q.orm.insert(q.t.queuePosition).values({
        itemId: "queue",
        position: 3,
        busySlots: 2,
        totalSlots: 2,
        updatedAt: NOW,
      }),
  );
  const text = async (id: string, audience: PhaseAudience) =>
    (await f.read(id, NOW, audience))!.currentPhase.text;
  expect(await text("blocked", f.dashboard)).toBe("Blocked by PAS-1 and PAS-2");
  expect(await text("blocked", { ...f.dashboard, issues: new Set(["PAS-2"]) })).toBe(
    "Blocked by PAS-2 and another issue",
  );
  expect(await text("blocked", f.linear)).toBe("Blocked by 2 other issues");
  expect(await f.read("pinned")).toMatchObject({
    currentPhase: {
      code: "pinned_slot",
      text: "Waiting for a slot on hetzner-01, where the session runs",
      since: new Date(NOW - 1_320_000).toISOString(),
    },
  });
  expect(await text("pinned", f.linear)).toBe(
    "Waiting for a slot on the runner where the session runs",
  );
  expect(await text("pinned", { ...f.dashboard, runnerNames: new Set() })).not.toContain("hetzner");
  expect(await text("access", f.dashboard)).toBe("Repository access required");
  expect((await f.read("access"))!.currentPhase.code).toBe("access_pending");
  expect(await text("access", f.linear)).toBe("Waiting for access");
  expect(await text("queue", f.dashboard)).toBe("Waiting for a runner (2 items ahead)");
  expect(await f.read("queue", NOW, { ...f.linear, workspaceId: "other" })).toBeUndefined();
});

test("a full page costs the same queries as one item and reads write nothing", async () => {
  const f = await fixture();
  const ids = ["p1", "p2", "p3", "p4", "p5"];
  for (const id of ids) await f.queue(id);
  await seed(f.db, claimedStart(f.db, "p1", NOW + 60_000));
  const one = await queriesDuring(f.db, () =>
    f.db.run((q) => currentPhasesForItemsSteps(q, [{ id: "p1" }], NOW, f.dashboard)),
  );
  const page = await queriesDuring(f.db, () =>
    f.db.run((q) =>
      currentPhasesForItemsSteps(
        q,
        ids.map((id) => ({ id })),
        NOW,
        f.dashboard,
      ),
    ),
  );
  expect(page.length).toBe(one.length);
  expect(page.filter((query) => /^\s*(insert|update|delete)/i.test(query))).toEqual([]);
});
