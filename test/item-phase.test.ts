import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  CLOSEOUT_WAITS,
  MERGE_WAITS,
  QUEUE_WAITS,
  WAIT_REASONS,
  WORK_ITEM_STATES,
  isTerminalWorkItemState,
  ulid,
  type SlotWait,
  type WaitReason,
  type WorkItemState,
} from "../src/core";
import {
  addWorkflowRunSteps,
  beginImplementRun,
  fixRoundsSteps,
  fixTriesSteps,
  getWorkItem,
  holdForRunnerSetup,
  insertStartedRunSteps,
  itemPhaseOperation,
  restart,
  restartLimitSteps,
  itemPhaseObservationsSteps,
  saveItemHolds,
  syncSteps,
  type Db,
  type ItemRunnerVerdictsOutcome,
  type Q,
} from "../src/db";
import {
  PLAIN,
  currentPhasesForItemsSteps,
  detailedStatusOf,
  itemDetailedStatusesSteps,
  itemLeavingStatusesSteps,
  itemStatusesSteps,
  outsideOf,
  statusOf,
  type Means,
  type PhaseAudience,
  type Status,
  type StatusFacts,
  type StatusReads,
  type StepFact,
  type WorkFact,
} from "../src/item-phase";
import type { VmFailureWords } from "../src/plugins";
import { dashboardPath } from "../src/dashboard-links";
import { FLOW_RULES } from "../src/issue-flows";
import { itemIssueVmPhasesSteps } from "../src/issue-vm";
import { dispatch } from "../src/scheduler";
import { ownWords, runsSeenSteps } from "../src/workflows";
import { workspaceAdmission } from "./fake-workspace";
import { insertWorkItemSteps, seed } from "./pglite-fixtures";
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
    workspaceId: fixture.workspace.id,
    runnerNames: "all",
    issues: "all",
    accessDetail: true,
  };
  const nameless: PhaseAudience = {
    ...{ workspaceId: fixture.workspace.id, accessDetail: false },
    ...{ runnerNames: new Set(), issues: new Set() },
  };
  const read = async (ids: string[], audience: PhaseAudience = dashboard, now = NOW) =>
    db.run((q) => currentPhasesForItemsSteps(q, ids, now, audience));
  const phase = async (id: string, audience: PhaseAudience = dashboard, now = NOW) =>
    (await read([id], audience, now)).get(id)?.currentPhase;
  return { db, ...fixture, dashboard, nameless, read, phase };
}

function setState(db: Db, id: string, state: WorkItemState) {
  return seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
}

const iso = (at: number) => new Date(at).toISOString();

test("each lifecycle state has its coarse phase and working states need a live job", async () => {
  const { db, queue, phase } = await world();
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
  const { db, queue, phase, dashboard, nameless } = await world();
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
  expect((await phase("held", nameless))?.text).toBe("Blocked by 2 other issues");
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
  const { db, queue, pair, phase, nameless } = await world();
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
  expect((await phase("resuming", nameless))?.text).toBe("Waiting for a free runner");
});

test("a missing verdict through admit stores a placement observation", async () => {
  const { db, queue, pair, pass, phase, nameless } = await world();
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
  expect((await phase("waiting", nameless))?.text).toBe("Waiting for issue VM admission");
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
  expect((await phase("waiting", nameless))?.text).toBe("Waiting for a runner");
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
  const { db, queue, phase, nameless } = await world();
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
    expect((await phase("third", nameless))?.text).toBe("Waiting for a runner");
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
  const { db, phase, operation, nameless } = await runningItem();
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
  expect((await phase("item", nameless))?.text).toBe("Sending work to the runner");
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

test("an item whose issue VM is being set up shows the line of its stage, not a runner wait", async () => {
  const { db, queue, dashboard, nameless } = await world();
  await queue("booting");
  const hold = (blocker: string, slot?: SlotWait, reason: "slot" | "blocked" = "slot") =>
    saveItemHolds(db, [{ itemId: "booting", reason, blockers: [blocker], slot }], NOW - 5_000);
  const line = "Boat starts the VM";
  const read = async (
    vm: { phase: string; failure?: VmFailure } | null,
    audience: PhaseAudience = dashboard,
  ) =>
    (
      await db.run((q) =>
        currentPhasesForItemsSteps(q, ["booting"], NOW, audience, () =>
          syncSteps(() => (vm ? { ...vm, line, since: NOW - 1_000 } : null)),
        ),
      )
    ).get("booting")?.currentPhase;
  await hold("Waiting for its issue VM to be created", { code: "creating" });
  const booting = {
    code: "issue_vm_booting",
    text: line,
    kind: "working" as const,
    since: iso(NOW - 1_000),
    lastSignalAt: iso(NOW - 1_000),
  };
  expect(await read({ phase: "booting" })).toEqual(booting);
  expect(await read({ phase: "booting" }, nameless)).toEqual(booting);
  expect((await read(null))?.code).toBe("runner_wait");
  expect((await read({ phase: "failed" }))?.code).toBe("runner_wait");
  for (const phase of ["booting", "failed"])
    expect(await read({ phase, failure: {} })).toMatchObject({
      ...{ code: "issue_vm_failed", kind: "waiting" },
      text: "Boat starts the VM. Paws tries again.",
    });
  for (const phase of ["sleeping", "removing"])
    expect((await read({ phase, failure: {} }))?.code).toBe("runner_wait");

  await hold("Waiting for a free runner", { code: "free_runner" });
  expect((await read({ phase: "packages" }))?.code).toBe("issue_vm_packages");
  expect((await read({ phase: "ready" }))?.code).toBe("issue_vm_ready");

  const refused = "Its issue VM paws-iv-1 can't take it: no Claude sign-in";
  await hold(refused);
  expect((await read({ phase: "ready" }))?.text).toBe(refused);
  expect((await read({ phase: "failed", failure: {} }))?.text).toBe(refused);
  expect((await read({ phase: "booting" }))?.code).toBe("issue_vm_booting");

  await hold("PAS-1", undefined, "blocked");
  expect((await read({ phase: "booting" }))?.code).toBe("blocked");
  expect((await read({ phase: "failed", failure: {} }))?.code).toBe("blocked");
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

/* Invariant: The rules of the status, on facts alone. */
const fact = (id: string, over: Partial<StepFact> = {}): StepFact => ({
  ...{ id, title: id, plugin: null, state: "running", optional: false, closed: false },
  ...{ again: false, tries: null },
  ...{ ask: null, stuck: null, hold: null, setup: null, sign: null, said: null, since: null },
  ...over,
});
const factsWith = (steps: readonly StepFact[], over: Partial<StatusFacts> = {}): StatusFacts => ({
  work: { state: "active", since: 1, ask: null, hold: null },
  run: { id: "run", ended: null, endedAt: null },
  ...{ seesRun: true, steps, rounds: [], ...over },
});
const workIs = (state: WorkFact["state"], over: Partial<WorkFact> = {}): WorkFact => ({
  ...{ state, since: 1, ask: null, hold: null, ...over },
});
const word = (code: string) => ({ code, line: `Line of ${code}` });
const ASKS = { state: "asking", ask: { ...word("decision"), answerable: true } } as const;
const STUCK = { state: "failed", stuck: word("failed") } as const;
const HELD = { hold: { ...word("slot"), means: "waiting" } } as const;
const MAKES_VM = { hold: { ...word("vm"), means: "working" } } as const;
const UNSET = { setup: word("plugin_missing") } as const;
const SILENT = { sign: { at: 5, late: true } } as const;
const SAYS = { said: { ...word("says"), means: "waiting" } } as const;

test.each<[string, Partial<StepFact>, Means, string]>([
  ["a question comes before every other fact", { ...ASKS, ...HELD, ...SAYS }, "person", "decision"],
  ["a failure comes before a hold", { ...STUCK, ...HELD, ...UNSET }, "failed", "failed"],
  ["an unclear end waits for Retry too", { ...STUCK, state: "unclear" }, "failed", "failed"],
  ["a hold comes before a missing plugin", { ...HELD, ...UNSET, ...SILENT }, "waiting", "slot"],
  ["a machine in the making is work", { ...MAKES_VM, ...SILENT }, "working", "vm"],
  ["an admin has to set the plugin up", { ...UNSET, ...SILENT }, "person", "plugin_missing"],
  ["a late sign says more than old words", { ...SILENT, ...SAYS }, "unknown", "no_activity"],
  ["the step says it itself", { ...SAYS, sign: { at: 5, late: false } }, "waiting", "says"],
  ["a step that says nothing runs", {}, "working", "running"],
  ["a step that may run waits for a place", { state: "ready" }, "waiting", "ready"],
  [
    "a hold that blocks the answer shows first",
    { state: "asking", ask: { ...word("decision"), answerable: false }, ...HELD },
    "waiting",
    "slot",
  ],
])("%s", (_, over, means, code) => {
  const now = statusOf(factsWith([fact("one", over)]));
  expect(now).toMatchObject({ means, code, step: { run: "run", id: "one" } });
  expect(now.steps).toMatchObject([{ means, code, asks: over.ask !== undefined }]);
});

test("the headline is the most urgent step, and the first in the file among equals", () => {
  const steps = [
    fact("waits", HELD),
    fact("silent", SILENT),
    fact("works"),
    fact("broken", STUCK),
    fact("asks", ASKS),
  ];
  const order: [string | undefined, Means][] = [];
  for (let left = steps; left.length;) {
    const { step, means } = statusOf(factsWith(left));
    order.push([step?.id, means]);
    left = left.filter(({ id }) => id !== step?.id);
  }
  expect(order).toEqual([
    ["asks", "person"],
    ["broken", "failed"],
    ["works", "working"],
    ["silent", "unknown"],
    ["waits", "waiting"],
  ]);
  const same = statusOf(factsWith([fact("first", ASKS), fact("second", ASKS)]));
  expect(same.step?.id).toBe("first");
  const optional = factsWith([fact("extra", { ...STUCK, optional: true }), fact("waits", HELD)]);
  expect(statusOf(optional)).toMatchObject({ means: "waiting", step: { id: "waits" } });
  expect(statusOf(optional).steps[0]).toMatchObject({ means: "failed", optional: true });
});

test("a silent step hides neither an approval nor healthy work, and nobody else counts it", () => {
  const steps = [fact("quiet", SILENT), fact("works"), fact("asks", ASKS)];
  expect(statusOf(factsWith(steps))).toMatchObject({ means: "person", silent: 1 });
  expect(statusOf(factsWith(steps.slice(0, 2)))).toMatchObject({ means: "working", silent: 1 });
  expect(statusOf(factsWith(steps.slice(0, 1)))).toMatchObject({
    ...{ means: "unknown", silent: 1, since: null, lastSignalAt: iso(5) },
  });
  const hidden = statusOf(factsWith(steps, { seesRun: false }));
  expect(hidden).toMatchObject({ means: "person", silent: 0, steps: [], step: null });
  const planned = fact("looks", { ...SAYS, sign: null });
  expect(statusOf(factsWith([planned]))).toMatchObject({ means: "waiting", silent: 0 });
});

test.each<[WorkFact["state"], Means, string, Status["outcome"]]>([
  ["planned", "not_started", "not_started", null],
  ["paused", "paused", "paused", null],
  ["manual", "paused", "manual", null],
  ["merged", "done", "merged", "merged"],
  ["completed", "done", "completed", "completed"],
  ["cancelled", "cancelled", "cancelled", "cancelled"],
])("work that is %s speaks as a whole", (state, means, code, outcome) => {
  const ended = { id: "run", ended: "done", endedAt: 2 } as const;
  const run = state === "merged" || state === "completed" ? ended : null;
  const steps = [fact("build", state === "planned" ? { state: "open" } : ASKS)];
  const now = statusOf(factsWith(steps, { work: workIs(state), run }));
  expect(now).toMatchObject({ means, code, outcome, step: null });
});

test("work that waits before its first step says for what, and a person comes first", () => {
  const steps = [fact("build", { state: "open" })];
  const planned = (over: Partial<WorkFact>) =>
    statusOf(factsWith(steps, { work: workIs("planned", over), run: null }));
  expect(planned({ hold: word("blocked") })).toMatchObject({ means: "waiting", code: "blocked" });
  const both = planned({ ask: word("start_request"), hold: word("blocked") });
  expect(both).toMatchObject({ means: "person", code: "start_request" });
  /* Why: A step of the flow that asks before the agent starts has begun. */
  const gate = factsWith([fact("go", ASKS), ...steps], { work: workIs("planned") });
  expect(statusOf(gate)).toMatchObject({ means: "person", step: { id: "go" } });
});

test("after the merge the later step speaks and the outcome stays", () => {
  const after = (over: Partial<StepFact>) =>
    statusOf(
      factsWith([fact("merge", { state: "done" }), fact("deploy", over)], {
        work: workIs("merged"),
      }),
    );
  expect(after({})).toMatchObject({ means: "working", outcome: "merged", step: { id: "deploy" } });
  expect(after(STUCK)).toMatchObject({ means: "failed", outcome: "merged" });
});

test("failed work waits for Retry, also when no step of it is open", () => {
  const failed = (steps: readonly StepFact[]) =>
    statusOf(factsWith(steps, { work: workIs("failed") }));
  expect(failed([fact("build", STUCK)])).toMatchObject({ means: "failed", outcome: "failed" });
  expect(failed([])).toMatchObject({ means: "failed", code: "failed", step: null });
  expect(statusOf(factsWith([]))).toMatchObject({ means: "waiting", code: "between_steps" });
});

test("a step that says something is shown by it, and its result only once it is done", () => {
  const said = {
    ...word("live"),
    facts: { all: 4 },
    since: 3,
    signalAt: 7,
    means: "result",
  } as const;
  const [done, runs] = statusOf(
    factsWith([fact("a", { state: "done", said }), fact("b", { said })]),
  ).steps;
  expect(done).toMatchObject({
    ...{ means: "done", code: "live", line: "Line of live", facts: { all: 4 } },
    ...{ since: iso(3), lastSignalAt: iso(7) },
  });
  expect(runs).toMatchObject({ means: "working", code: "running", facts: {} });
  const looks = fact("c", { said: { ...said, means: "waiting", until: 9 } });
  expect(statusOf(factsWith([looks]))).toMatchObject({
    ...{ means: "waiting", until: iso(9), lastSignalAt: iso(7), silent: 0 },
  });
});

test("a step whose run ended asks nobody, owes nothing and never takes the headline", () => {
  const who = {
    who: { kind: "you", name: null },
    act: { kind: "a", label: "b", href: "c" },
  } as const;
  const steps = [
    fact("asks", { ...ASKS, closed: true }),
    fact("quiet", { ...SILENT, closed: true }),
    fact("broken", { state: "failed", stuck: { ...word("failed"), ...who }, closed: true }),
    fact("later", { state: "open", closed: true }),
    fact("works"),
  ];
  const now = statusOf(factsWith(steps));
  expect(now).toMatchObject({ means: "working", step: { id: "works" }, silent: 0 });
  expect(now.steps).toMatchObject([
    { means: "cancelled", code: "stopped", asks: false },
    { means: "cancelled", code: "stopped", silent: false },
    { means: "failed", who: null, act: null },
    { means: "cancelled", code: "skipped" },
    { means: "working" },
  ]);
});

test("a run without work has a status from its start to its end", () => {
  const run = (ended: "done" | "stopped" | "replaced" | null, over: Partial<StepFact>) =>
    statusOf(
      factsWith([fact("look", over)], { work: null, run: { id: "run", ended, endedAt: 9 } }),
    );
  expect(run(null, { state: "open" })).toMatchObject({ means: "not_started", outcome: null });
  expect(run(null, { state: "ready" })).toMatchObject({ means: "waiting", code: "ready" });
  expect(run(null, {})).toMatchObject({ means: "working", outcome: null });
  expect(run(null, STUCK)).toMatchObject({ means: "failed", outcome: "failed" });
  expect(run("done", { state: "done" })).toMatchObject({ means: "done", outcome: "completed" });
  for (const ended of ["stopped", "replaced"] as const)
    expect(run(ended, ASKS)).toMatchObject({
      ...{ means: "cancelled", code: ended, outcome: "cancelled", step: null, since: iso(9) },
    });
});

test("a fix round marks the steps that run again, and only the detailed status lists the rounds", () => {
  const steps = [
    fact("build", { again: true, tries: { round: 2, most: 3 } }),
    fact("check", { state: "open", again: true }),
  ];
  const rounds = [
    { cause: "ci", round: 1, most: null, outcome: "not_fixed" },
    { cause: "ci", round: 2, most: 3, outcome: null },
  ] as const;
  const now = detailedStatusOf(factsWith(steps, { rounds }));
  expect(now.steps).toMatchObject([
    { means: "working", again: true, tries: { round: 2, most: 3 } },
    { means: "not_started", again: true, tries: null },
  ]);
  expect(now.rounds).toEqual(rounds);
  expect(statusOf(factsWith(steps, { rounds }))).not.toHaveProperty("rounds");
});

test("somebody who may not see the run gets its meaning and a plain line", () => {
  const ask = {
    ...{ ...word("decision"), facts: { open: 3 }, detail: "secret", since: 4, answerable: true },
    ...{ who: { kind: "team", name: "Web" } as const, act: { kind: "a", label: "b", href: "c" } },
  };
  const steps = [fact("go", { ...ASKS, ask })];
  const rounds = [{ cause: "ci", round: 1, most: null, outcome: null }] as const;
  expect(detailedStatusOf(factsWith(steps, { rounds }))).toMatchObject({
    ...{ detail: "secret", facts: { open: 3 }, who: { name: "Web" }, since: iso(4) },
  });
  expect(detailedStatusOf(factsWith(steps, { rounds, seesRun: false }))).toEqual({
    ...{ means: "person", code: "person", line: PLAIN.person, facts: {}, who: null, act: null },
    ...{ since: null, until: null, lastSignalAt: null, outcome: null, step: null, steps: [] },
    ...{ silent: 0, detail: null, rounds: [] },
  });
  /* Why: What the work says as a whole comes from the issue, which this person may see. */
  const paused = factsWith(steps, { work: workIs("paused"), seesRun: false });
  expect(statusOf(paused)).toMatchObject({ means: "paused", code: "paused", since: iso(1) });
});

/* Invariant: How many of the four steps are behind the work. */
const DONE: Partial<Record<WorkItemState, number>> = { verifying: 1, merge_queue: 2 };
const PERSON: Partial<Record<WaitReason, string>> = {
  ...{ start_request: "starter", head_approval: "starter" },
  ...{ review: "outside", github_review: "outside" },
  ...{ merge_plugin: "admin", github_missing: "admin" },
  ...{ code_host_missing: "admin", runner_setup: "admin" },
};
/* Invariant: The waits that a step words itself. Without the numbers that `ahead`, a review and `check_hold` need, the plain line stands in. */
const OF_STEP: Partial<Record<WaitReason, string>> = {
  ...{ github_queue: "host_lane", review_unreadable: "unread", merge_outcome: "confirming" },
  ...{ leaving_queue: "leaving", branch_update: "updating", rate_limit: "limit", ci: "ci_wait" },
};
const SEES_ALL: StatusReads = {
  ...{ runnerNames: "all", issues: "all", accessDetail: true, runs: "all" },
  ...{ viewer: { userId: null, admin: false }, flows: FLOW_RULES, path: dashboardPath },
  ...{ words: ownWords, codeHost: "GitHub" },
};
const stateFor = (reason: WaitReason): WorkItemState => {
  if (reason === "start_request") return "proposed";
  if (reason === "usage_pause") return "running";
  if (Object.hasOwn(CLOSEOUT_WAITS, reason)) return "verifying";
  return Object.hasOwn(MERGE_WAITS, reason) || reason === "head_approval"
    ? "merge_queue"
    : "queued";
};

test("each of the 58 reasons has its meaning, the step it holds and who has to act", async () => {
  const { db } = await world();
  const reasons = Object.keys(WAIT_REASONS) as WaitReason[];
  expect(reasons).toHaveLength(58);
  await db.transaction(function* (q) {
    for (const reason of reasons) {
      const state = stateFor(reason);
      yield* insertWorkItemSteps(q, reason, NOW);
      if (state !== "proposed") yield* insertStartedRunSteps(q, reason, NOW, DONE[state]);
      yield* q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, reason)));
      const scheduler = (QUEUE_WAITS as readonly string[]).includes(reason);
      yield* q.exec(
        q.orm.insert(q.t.waitRecord).values({
          ...{ itemId: reason, reason, itemState: state, line: `Line of ${reason}`, since: NOW },
          detail: scheduler ? { scheduler } : {},
        }),
      );
    }
  });
  const read = (reads: StatusReads) =>
    db.run((q) => itemDetailedStatusesSteps(q, reasons, NOW, reads));
  const found = await read(SEES_ALL);
  for (const reason of reasons) {
    const who = PERSON[reason] ?? null;
    const own = OF_STEP[reason] ? `paws/merge.${OF_STEP[reason]}` : reason;
    const code = reason === "item_clock" ? "queued" : own;
    expect({ reason, now: found.get(reason) }).toMatchObject({
      reason,
      now: { means: who ? "person" : "waiting", code, silent: 0, who: who && { kind: who } },
    });
  }
  /* Security: The saved sentence can name a runner or an issue, so a place outside gets the one that Paws has for the reason. */
  const leaving = await db.run((q) => itemLeavingStatusesSteps(q, reasons, NOW, SEES_ALL));
  for (const reason of reasons) {
    const { code, line } = outsideOf(leaving.get(reason)!, { workflowWords: true });
    expect({ reason, line }).not.toMatchObject({ line: expect.stringContaining("Line of") });
    const ours = WAIT_REASONS[reason].line ?? PLAIN[PERSON[reason] ? "person" : "waiting"];
    if (code === reason) expect(line.toLowerCase()).toBe(ours.toLowerCase());
  }
  /* Invariant: No reason is ever empty, also for a reader without the words of the steps. Those get the plain line, which has one place. */
  const unworded = reasons.filter((reason) => !WAIT_REASONS[reason].line);
  expect<string[]>(unworded.toSorted()).toEqual([
    ...["ahead", "branch_update", "check_hold", "ci", "github_queue", "github_review"],
    ...["leaving_queue", "merge_outcome", "rate_limit", "review", "review_unreadable"],
  ]);
  const alone = await read({ ...SEES_ALL, accessDetail: false, words: () => null });
  for (const reads of [found, alone])
    for (const reason of reasons) expect(reads.get(reason)!.line).toMatch(/\w/);
  for (const reason of unworded)
    expect(alone.get(reason)!.line).toBe(PLAIN[PERSON[reason] ? "person" : "waiting"]);
  expect(found.get("start_request")!.step).toBeNull();
  const stepOf = (reason: WaitReason) => found.get(reason)!.step?.id;
  expect([stepOf("slot"), stepOf("offline"), stepOf("ci")]).toEqual([
    ...["implement", "closeout", "pr"],
  ]);
});

type VmFailure = Pick<VmFailureWords, "who" | "act">;
test("queued work waits for its machine, and works while that is being made", async () => {
  const { db, queue } = await world();
  await queue("item");
  const line = "Waiting for its issue VM to start.";
  await saveItemHolds(db, [{ itemId: "item", reason: "slot", blockers: [line] }], NOW);
  const read = async (vms?: StatusReads["vms"], admin = false) => {
    const reads = { ...SEES_ALL, vms, viewer: { userId: null, admin } };
    return (await db.run((q) => itemStatusesSteps(q, ["item"], NOW, reads))).get("item");
  };
  expect(await read()).toMatchObject({ means: "waiting", line, step: { id: "implement" } });
  const at = (phase: string, failure?: VmFailure, admin = false) => {
    const vm = { phase, since: NOW, line: "Boat said so", ...(failure ? { failure } : {}) };
    return read(() => syncSteps(() => new Map([["item", vm]])), admin);
  };
  expect(await at("booting")).toMatchObject({
    ...{ means: "working", code: "issue_vm_booting", since: iso(NOW), line: "Boat said so" },
    ...{ who: null, act: null },
  });
  const setsUp = { phase: "connecting", since: NOW, line: "403 at vault-7", outside: "Installs" };
  const vms = () => syncSteps(() => new Map([["item", setsUp]]));
  const leaving = await db.run((q) =>
    itemLeavingStatusesSteps(q, ["item"], NOW, { ...SEES_ALL, vms }),
  );
  expect(outsideOf(leaving.get("item")!, { workflowWords: true })).toMatchObject({
    ...{ code: "issue_vm_connecting", line: "Installs", who: null },
  });
  /* Invariant: The provider says who has to act. Paws says who that is, what comes next and who gets the button. */
  const failed = { means: "waiting", line: "Boat said so. Paws tries again." };
  const replacing = { code: "replacing" } as const;
  await saveItemHolds(
    db,
    [{ itemId: "item", reason: "slot", blockers: [line], slot: replacing }],
    NOW,
  );
  expect(await at("failed", {})).toMatchObject({ ...failed, who: null, act: null });
  const settings = { who: "admin", act: "plugin-settings" } as const;
  const admin = { kind: "admin", name: null };
  expect(await at("failed", settings)).toMatchObject({ ...failed, who: admin, act: null });
  expect(await at("failed", settings, true)).toMatchObject({
    ...{ ...failed, who: { kind: "you" } },
    act: { kind: "plugin-settings", href: dashboardPath("/workspace/plugins") },
  });
  expect(await at("failed", { who: "admin" }, true)).toMatchObject({ ...failed, act: null });
  expect(await at("failed", { who: "admin", act: "connections" }, true)).toMatchObject({
    act: { kind: "connections", href: dashboardPath("/settings/connections") },
  });
  expect(await at("failed", { who: "outside" })).toMatchObject({
    who: { kind: "outside", name: null },
  });
  expect(await at("failed", { who: "starter", act: "connections" })).toMatchObject({
    ...{ who: { kind: "starter" }, act: null },
  });
  expect(await at("failed", { who: "team", act: "plugin-settings" }, true)).toMatchObject({
    ...{ who: { kind: "team", name: null }, act: { kind: "plugin-settings" } },
  });
});

test("a merge wait brings its numbers, and what the agent has to do asks no person", async () => {
  const { db } = await world();
  const details = {
    checks: { reason: "ci", fact: { code: "checks", passed: 3, total: 8 } },
    approval: { reason: "review", fact: { code: "approval", queue: true } },
    feedback: { reason: "review", fact: { code: "feedback" } },
    paused: { reason: "ci", pausedAt: NOW },
  } as const;
  await db.transaction(function* (q) {
    for (const [id, { reason, ...detail }] of Object.entries(details)) {
      yield* insertWorkItemSteps(q, id, NOW);
      const state = "merge_queue";
      yield* insertStartedRunSteps(q, id, NOW, DONE[state]);
      yield* q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
      yield* q.exec(
        q.orm
          .insert(q.t.waitRecord)
          .values({ ...{ itemId: id, reason, itemState: state, line: "x" }, detail, since: NOW }),
      );
    }
  });
  const found = await db.run((q) =>
    itemStatusesSteps(q, Object.keys(details), NOW, { ...SEES_ALL, accessDetail: false }),
  );
  expect(found.get("checks")).toMatchObject({
    ...{ means: "waiting", code: "paws/merge.ci", line: "3 of 8 CI checks passed" },
    facts: { why: "checks", passed: 3, total: 8 },
  });
  expect(found.get("approval")).toMatchObject({ means: "person", who: { kind: "outside" } });
  expect(found.get("feedback")).toMatchObject({ means: "waiting", who: null });
  expect(found.get("paused")).toMatchObject({ means: "waiting", code: "merge_turn" });
});

test("a fix round shows its try, its limit and what runs again", async () => {
  const { db } = await world();
  const sendBack = async (id: string, reason: "ci" | "review" | "answer", now: number) => {
    const item = (await getWorkItem(db, id))!;
    await restart(db, item, { reason, body: reason, now, limit: 3 });
  };
  for (const id of ["one", "two", "three"])
    await db.transaction(function* (q) {
      yield* insertWorkItemSteps(q, id, NOW);
      yield* insertStartedRunSteps(q, id, NOW);
    });
  await sendBack("one", "ci", NOW);
  await sendBack("two", "ci", NOW);
  await sendBack("two", "review", NOW + 1);
  await sendBack("three", "ci", NOW);
  await sendBack("three", "answer", NOW + 1);
  await sendBack("three", "ci", NOW + 2);
  const ids = ["one", "two", "three"];
  const tries = await db.run((q) => fixTriesSteps(q, [...ids, "nothing"]));
  for (const id of ids)
    expect(tries.get(id)).toEqual(
      await db.run(function* (q) {
        return { round: yield* fixRoundsSteps(q, id), most: yield* restartLimitSteps(q, id) };
      }),
    );
  expect(ids.map((id) => tries.get(id)?.round)).toEqual([1, 2, 1]);
  expect(tries.has("nothing")).toBeFalse();
  const status = (await db.run((q) => itemDetailedStatusesSteps(q, ids, NOW + 3, SEES_ALL))).get(
    "two",
  )!;
  expect(status.steps).toMatchObject([
    { id: "implement", again: true, tries: { round: 2, most: 3 } },
    { id: "closeout", means: "not_started", again: true },
    { id: "pr", again: false },
    { id: "merge", again: false },
  ]);
  expect(status.rounds.map(({ cause, round }) => [cause, round])).toEqual([
    ["ci", 1],
    ["review", 2],
  ]);
});

test("work shows the steps of Paws' own flow in every state, and is a fault without its run", async () => {
  const { db } = await world();
  const live: readonly WorkItemState[] = WORK_ITEM_STATES.filter(
    (state) => state !== "proposed" && state !== "planning" && !isTerminalWorkItemState(state),
  );
  await db.transaction(function* (q) {
    for (const state of WORK_ITEM_STATES) {
      yield* insertWorkItemSteps(q, state, NOW);
      if (live.includes(state)) yield* insertStartedRunSteps(q, state, NOW, DONE[state]);
      yield* q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, state)));
    }
    yield* q.exec(
      q.orm.insert(q.t.job).values({
        ...{ queue: "item.start", payload: { itemId: "recovering" }, status: "running" },
        ...{ runAt: NOW, lockedUntil: NOW + 60_000, createdAt: NOW },
      }),
    );
  });
  const read = () => db.run((q) => itemStatusesSteps(q, WORK_ITEM_STATES, NOW, SEES_ALL));
  const found = await read();
  const letter = ({ means }: Status["steps"][number]) =>
    means === "working" ? "W" : means.slice(0, 1);
  const table = [...found].map(([state, { means, outcome, step, steps }]) => [
    state,
    [means, outcome, step?.id ?? null, steps.map(letter).join("")],
  ]);
  /* Invariant: The letters are the meanings of build, check, pull request and merge, with W for working. */
  expect(Object.fromEntries(table)).toEqual({
    planning: ["not_started", null, null, "nnnn"],
    proposed: ["not_started", null, null, "nnnn"],
    queued: ["waiting", null, "implement", "wnnn"],
    running: ["unknown", null, "implement", "unnn"],
    paused: ["paused", null, null, "wnnn"],
    awaiting_input: ["person", null, "implement", "pnnn"],
    recovering: ["working", null, "implement", "Wnnn"],
    verifying: ["unknown", null, "closeout", "dunn"],
    failed: ["failed", "failed", "implement", "fnnn"],
    merge_queue: ["waiting", null, "pr", "ddwn"],
    manual: ["paused", null, null, "wnnn"],
    completed: ["done", "completed", null, ""],
    merged: ["done", "merged", null, ""],
    cancelled: ["cancelled", "cancelled", null, ""],
  });
  await seed(db, (q) => q.orm.delete(q.t.workflowRun));
  const lost = await read();
  const stands: Partial<Record<WorkItemState, string>> = {
    ...{ paused: "paused", manual: "manual", failed: "failed" },
  };
  for (const state of live)
    expect({ state, now: lost.get(state) }).toMatchObject({
      state,
      now: { code: stands[state] ?? "no_run", step: null, steps: [] },
    });
});

test("the status of 200 items takes as many queries as that of one, and writes nothing", async () => {
  const { db, workspace, userId } = await world();
  const ids = Array.from({ length: 200 }, (_, index) => `item-${index}`);
  const definition = {
    ...{ title: "Look", trigger: [], repositories: [] },
    steps: { look: { use: "test/look", with: {}, takes: {}, optional: false } },
  };
  await db.transaction(function* (q) {
    for (const id of ids) {
      yield* insertWorkItemSteps(q, id, NOW);
      const run = yield* addWorkflowRunSteps(
        q,
        {
          ...{ workspaceId: workspace.id, workflow: "look", team: null, subject: id, version: 1 },
          ...{ trigger: "paws/issue", definition, commit: null, input: {}, content: id },
          ...{ itemId: id, why: null },
        },
        { look: { state: "running" } },
        NOW,
      );
      const executionId = `execution-${id}`;
      yield* q.exec(
        q.orm.insert(q.t.execution).values({
          ...{ id: executionId, workspaceId: workspace.id, kind: "step", key: id, number: 1 },
          ...{ input: {}, changes: false, limitMs: 1, state: "working", createdAt: NOW },
        }),
      );
      yield* q.exec(
        q.orm
          .update(q.t.workflowStep)
          .set({ executionId })
          .where(eq(q.t.workflowStep.runId, run!.id)),
      );
    }
  });
  const reads: StatusReads = {
    ...{ ...SEES_ALL, viewer: { userId, admin: true }, vms: itemIssueVmPhasesSteps },
    runs: (q, runs) => runsSeenSteps(q, runs, userId),
  };
  const count = async (items: readonly string[]) => {
    const seen = { reads: 0, writes: 0 };
    const found = await db.run((q) => {
      const counted: Q = {
        ...q,
        all: (query) => (seen.reads++, q.all(query)),
        one: (query) => (seen.reads++, q.one(query)),
        exec: (query) => (seen.writes++, q.exec(query)),
      };
      return itemStatusesSteps(counted, items, NOW, reads);
    });
    expect(found.size).toBe(items.length);
    return seen;
  };
  const one = await count(ids.slice(0, 1));
  expect(await count(ids)).toEqual(one);
  expect(one.writes).toBe(0);
});
