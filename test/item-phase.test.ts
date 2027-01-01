import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { WORK_ITEM_STATES, ulid, type SlotWait } from "../src/core";
import { PHASE_KINDS as CONTRACT_KINDS } from "../src/dashboard/src/contract";
import {
  beginImplementRun,
  holdForRunnerSetup,
  itemPhaseOperation,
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
    proposed: ["proposed", "inactive"],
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

test("work held by a refused provider key asks for a new key and not for a sign-in", async () => {
  const { db, queue, phase } = await world();
  const hold = (itemId: string, provider?: string) =>
    holdForRunnerSetup(db, {
      ...{ itemId, ownerUserId: null, reason: "sign-in-expired", agent: "claude", now: NOW },
      provider,
    });
  await queue("key");
  await hold("key", "acme");
  await queue("sign-in");
  await hold("sign-in");
  expect((await phase("key"))?.text).toBe("Save a new acme key");
  expect((await phase("sign-in"))?.text).toBe("Sign in again");
});

test.each([{ revokedAt: NOW }, { status: "revoked" }])(
  "a setup hold stops naming a runner as soon as it is removed (%j)",
  async (change) => {
    const { db, queue, pair, phase } = await world();
    const runnerId = await pair("Old VM");
    await queue("waiting");
    await holdForRunnerSetup(db, {
      itemId: "waiting",
      ownerUserId: null,
      reason: "agent-not-signed-in",
      agent: "claude",
      runnerId,
      now: NOW,
    });
    expect((await phase("waiting"))?.text).toBe("Sign in on Old VM");
    await seed(db, (q) => q.orm.update(q.t.runner).set(change).where(eq(q.t.runner.id, runnerId)));
    expect(await phase("waiting")).toMatchObject({
      code: "setup_agent-not-signed-in",
      text: "Sign in on your runner",
      since: iso(NOW),
    });
  },
);

test("a capacity wait keeps its start time across reads and admit passes", async () => {
  const { db, queue, pair, phase, linear } = await world();
  const runnerId = await pair("hetzner-02");
  await queue("resuming");
  const pass = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: () =>
        syncSteps(() => ({
          repository: REPOSITORY,
          agent: "claude",
          agentLabel: "Claude",
          runners: [
            {
              id: runnerId,
              name: "hetzner-02",
              rejection: "busy",
              code: "no_free_capacity" as const,
              hostConfig: null,
            },
          ],
        })),
    });
  await pass(NOW);
  await pass(NOW + 60_000);
  const found = await phase("resuming", undefined, NOW + 120_000);
  expect(found).toMatchObject({
    code: "slot",
    text: "Waiting for a free runner",
    since: iso(NOW),
  });
  expect(await phase("resuming", undefined, NOW + 120_000)).toEqual(found);
  expect((await phase("resuming", linear))?.text).toBe("Waiting for a free runner");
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
  await pair("agentbox");
  await pass();
  expect(await rows()).toEqual([]);
});

test("the queue position counts the items ahead", async () => {
  const { db, queue, phase, linear } = await world();
  await queue("third");
  await seed(db, (q) =>
    q.orm
      .insert(q.t.queuePosition)
      .values({ itemId: "third", position: 3, busySlots: 1, totalSlots: 1, updatedAt: NOW }),
  );
  expect((await phase("third"))?.text).toBe("Waiting for a runner (2 items ahead)");
  await saveItemHolds(
    db,
    [
      {
        ...{ itemId: "third", reason: "slot", blockers: ["Waiting for a free runner"] },
        slot: { code: "free_runner" },
      },
    ],
    NOW,
  );
  expect((await phase("third"))?.text).toBe("Waiting for a runner (2 items ahead)");
  for (const reason of [
    "Waiting for its issue VM to start.",
    "Its issue VM goldbox can't take it: agent not signed in",
  ]) {
    await saveItemHolds(db, [{ itemId: "third", reason: "slot", blockers: [reason] }], NOW);
    expect((await phase("third"))?.text).toBe(reason);
    expect((await phase("third", linear))?.text).toBe("Waiting for a runner");
  }
});

test("reads skip other workspaces and use the same queries for 1 or 20 items", async () => {
  const { db, queue, read, dashboard } = await world();
  const ids = Array.from({ length: 20 }, (_, index) => `item-${index}`);
  for (const id of ids) await queue(id);
  await saveItemHolds(db, [{ itemId: "item-3", reason: "slot", blockers: ["full"] }], NOW);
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

async function runningItem() {
  const context = await world();
  const { db, queue, pair } = context;
  await queue("item");
  const { run } = await beginImplementRun(db, "item", NOW);
  const runnerId = await pair("box");
  await setState(db, "item", "running");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.job).values({
        queue: "run.resume",
        payload: { itemId: "item" },
        runAt: NOW,
        status: "running",
        lockedUntil: NOW + 10_000_000,
        createdAt: NOW,
      }),
    (q) =>
      q.orm.insert(q.t.runnerCommand).values({
        id: "command",
        runnerId,
        runId: run.id,
        generation: 1,
        kind: "run",
        envelope: {},
        expiresAt: NOW + 10_000_000,
      }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId,
        workspaceId: context.workspace.id,
        generation: 1,
        runnerFence: 1,
        commandId: "command",
        leaseUntil: NOW + 10_000_000,
      }),
  );
  let clock = NOW;
  const operation = (source: string, code: string) =>
    itemPhaseOperation(db, {
      itemId: "item",
      operationId: ulid(),
      source: `${source}:${run.id}`,
      code,
      runId: run.id,
      now: () => ++clock,
    });
  const update = (table: "runnerCommand" | "runnerWork", values: Record<string, number | null>) =>
    seed(db, (q) => q.orm.update(q.t[table]).set(values));
  return { ...context, run, operation, update };
}

test("a start step keeps its since until it advances, and ends with no row", async () => {
  const { db, phase, operation, linear } = await runningItem();
  expect(await phase("item")).toMatchObject({
    code: "runner_accept",
    text: "Waiting for box to accept the work",
    since: null,
  });
  const start = operation("start:implementer", "placement");
  await start.begin();
  expect((await phase("item"))?.text).toBe("Placing on a runner");
  await start.advance("start_commit");
  const preparing = await phase("item");
  expect(preparing).toMatchObject({ text: "Preparing starting commit", since: iso(NOW + 2) });
  expect(await phase("item", undefined, NOW + 1_953_000)).toEqual(preparing!);
  await start.advance("prompt");
  expect((await phase("item"))?.text).toBe("Preparing prompt");
  await start.advance("issue", { runnerName: "box" });
  expect((await phase("item"))?.text).toBe("Sending work to box");
  expect((await phase("item", linear))?.text).toBe("Sending work to the runner");
  await start.end();
  expect(await db.run((q) => itemPhaseObservationsSteps(q, ["item"]))).toEqual([]);
});

test("the turn ladder puts a quota pause, a tool wait and start rows ahead of runner work", async () => {
  const { db, run, phase, operation, update } = await runningItem();
  await update("runnerCommand", { acknowledgedAt: NOW + 5 });
  expect(await phase("item")).toMatchObject({ text: "Preparing on box", since: iso(NOW + 5) });
  const turn = operation("turn", "agent_working");
  await turn.begin({ runnerName: "box" });
  expect(await phase("item")).toMatchObject({ text: "Agent working on box", kind: "working" });
  await operation("restore", "session_restore").begin({ runnerName: "box" });
  expect((await phase("item"))?.text).toBe("Starting from the last checkpoint on box");
  await seed(db, (q) =>
    q.orm
      .insert(q.t.agentWait)
      .values({ runId: run.id, generation: 1, startedAt: NOW + 7, waitingMs: 0 }),
  );
  expect(await phase("item")).toMatchObject({
    text: "Waiting for a tool on box",
    since: iso(NOW + 7),
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.usagePause).values({
      runId: run.id,
      itemId: "item",
      agent: "claude",
      resumeAt: NOW + 3_600_000,
      pausedAt: NOW + 8,
    }),
  );
  expect(await phase("item")).toMatchObject({
    code: "usage_pause",
    text: `Waiting for agent quota until ${iso(NOW + 3_600_000).slice(11, 16)} UTC`,
  });
  await seed(db, (q) => q.orm.delete(q.t.usagePause));
  await update("runnerWork", { leaseUntil: NOW - 10_000_000 });
  expect((await phase("item"))?.kind).toBe("unknown");
  await update("runnerWork", { leaseUntil: NOW + 10_000_000 });
  await seed(db, (q) => q.orm.delete(q.t.agentWait));
  await setState(db, "item", "recovering");
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ version: sql`version + 1` }));
  expect((await phase("item"))?.text).toBe("Preparing on box");
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ currentRunId: null }));
  await seed(db, (q) => q.orm.delete(q.t.runnerWork));
  expect((await phase("item"))?.text).toBe("Recovering an interrupted turn");
});

test("a restore outcome names its reason and never claims a transfer for a missing snapshot", async () => {
  const { phase, operation } = await runningItem();
  const reasons = {
    no_snapshot: "no saved session",
    other_account: "different account",
    not_installed: "missing agent",
    download: "transfer failed",
    integrity: "checksum mismatch",
    unpack: "extraction failed",
    load: "session could not load",
  };
  for (const [reason, text] of Object.entries(reasons)) {
    await operation("restore", "session_new").begin({ runnerName: "box", reason }, "session_new");
    const found = (await phase("item"))!.text;
    expect(found).toBe(`Starting a new session on box from the last pushed commit · ${text}`);
    if (reason === "no_snapshot") expect(found).not.toMatch(/transfer|download|load/i);
    await operation("restore", "session_new").end();
  }
});

test("an item whose issue VM is being set up shows the VM's step, not a runner wait", async () => {
  const { db, queue, dashboard, linear } = await world();
  await queue("booting");
  const hold = (blocker: string, slot?: SlotWait, reason: "slot" | "blocked" = "slot") =>
    saveItemHolds(db, [{ itemId: "booting", reason, blockers: [blocker], slot }], NOW - 5_000);
  const read = async (
    vm: { phase: string; detail?: string } | null,
    audience: PhaseAudience = dashboard,
  ) =>
    (
      await db.run((q) =>
        currentPhasesForItemsSteps(q, ["booting"], NOW, audience, () =>
          syncSteps(() =>
            vm ? { phase: vm.phase, since: NOW - 1_000, detail: vm.detail ?? null } : null,
          ),
        ),
      )
    ).get("booting")?.currentPhase;
  await hold("Waiting for its issue VM to be created", { code: "creating" });
  expect(await read({ phase: "booting" })).toEqual({
    code: "issue_vm_booting",
    text: "Starting its issue VM",
    kind: "working",
    since: iso(NOW - 1_000),
    lastSignalAt: iso(NOW - 1_000),
  });
  expect((await read({ phase: "requested" }, linear))?.text).toBe("Requesting its issue VM");
  expect((await read({ phase: "installing" }))?.text).toBe("Installing the runner on its issue VM");
  expect((await read({ phase: "connecting", detail: "Installing Claude 2.1" }))?.text).toBe(
    "Setting up its issue VM: installing Claude 2.1",
  );
  expect((await read({ phase: "connecting" }))?.text).toBe(
    "Waiting for its issue VM's runner to connect",
  );
  expect((await read(null))?.code).toBe("runner_wait");
  expect((await read({ phase: "failed" }))?.code).toBe("runner_wait");

  await hold("Waiting for a free runner", { code: "free_runner" });
  expect((await read({ phase: "packages" }))?.text).toBe("Installing packages on its issue VM");
  expect((await read({ phase: "ready" }))?.text).toBe("Starting work on its issue VM");

  await hold("Its issue VM paws-iv-1 can't take it: no Claude sign-in");
  expect((await read({ phase: "ready" }))?.text).toBe(
    "Its issue VM paws-iv-1 can't take it: no Claude sign-in",
  );
  expect((await read({ phase: "booting" }))?.code).toBe("issue_vm_booting");

  await hold("PAS-1", undefined, "blocked");
  expect((await read({ phase: "booting" }))?.code).toBe("blocked");
});

test("work with no Linear session has a phase in its workspace", async () => {
  const { db, queue, phase } = await world();
  await queue("native");
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ sessionKey: null }).where(eq(q.t.workItem.id, "native")),
  );
  await saveItemHolds(db, [{ itemId: "native", reason: "slot", blockers: [] }], NOW);
  expect((await phase("native"))?.text).toBe("Waiting for a free runner");
});
