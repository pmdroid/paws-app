import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertRun,
  listAgentBindings,
  listItemHolds,
  recordRunnerCapacity,
  runnerSlotMoveSteps,
  schedulerRunnerSlots,
  setJournalSink,
  type Db,
} from "../src/db";
import { restoreForRun, storedSessionMoveSteps } from "../src/runner-backend";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { offerFixtureModels, seed, signInFixtureRunner } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const MINUTE = 60_000;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function pinnedToFullRunner(
  otherFree: boolean,
  pinned = ["pinned"],
  { agent = "claude", pinnedSlots = 1, legacyPin = true } = {},
) {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const hetzner1 = await pair("hetzner-01", pinnedSlots, [REPOSITORY]);
  const hetzner2 = await pair("hetzner-02", 1, [REPOSITORY]);
  if (agent !== "claude")
    for (const runnerId of [hetzner1, hetzner2]) await signInFixtureRunner(db, runnerId, agent);
  const work = (runId: string, runnerId: string, ended: boolean) =>
    seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace.id,
        commandId: runId,
        generation: 1,
        runnerFence: 0,
        leaseUntil: ended ? NOW - 1 : NOW + 24 * 60 * MINUTE,
        ...(ended ? { endedAt: NOW - 1, teardownConfirmedAt: NOW - 1 } : {}),
      }),
    );
  const occupy = async (itemId: string, runnerId: string) => {
    await queue(itemId);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, itemId)),
    );
    await work((await insertRun(db, { itemId, now: NOW, status: "active" })).id, runnerId, false);
  };
  await occupy("busy", hetzner1);
  if (!otherFree) await occupy("elsewhere", hetzner2);
  const runs: string[] = [];
  for (const itemId of pinned) {
    await queue(itemId);
    const run = await insertRun(db, { itemId, now: NOW, status: "ended" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, itemId)),
    );
    await work(run.id, hetzner1, true);
    runs.push(run.id);
  }
  const pass = async (now: number, ownerCap?: number, moveStoredSessions = false) => {
    await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: now }));
    return dispatch(db, {
      now,
      ownerCap: ownerCap ?? null,
      admission: workspaceAdmission(db),
      itemRunners: function* (q, itemId) {
        const verdicts = yield* itemRunnerVerdictsSteps(
          q,
          db,
          { itemId, agent, now },
          { restoreForRun },
        );
        // Exercise the scheduler's existing automatic moves independently of the new preference.
        // Once a move hands the item over, placement stops offering the old runner.
        const source = verdicts?.runners.find((r) => r.id === hetzner1 && r.rejection === null);
        if (!legacyPin || !pinned.includes(itemId) || !source || !verdicts) return verdicts;
        return {
          ...verdicts,
          runners: [source],
          pinnedRunnerId: hetzner1,
          placementPinnedRunnerId: hetzner1,
        };
      },
      ...(moveStoredSessions
        ? { storedSessionMove: (q, input) => storedSessionMoveSteps(q, db, input) }
        : {}),
    });
  };
  const runId = runs[0]!;
  const binding = async (runnerId: string) =>
    (await listAgentBindings(db, workspace.id)).find(
      (b) => b.runnerId === runnerId && b.agent === agent && b.removedAt === null,
    )!;
  const storeSession = async ({ status = "sealed", sameAccount = true } = {}) => {
    const source = await binding(hetzner1);
    const target = await binding(hetzner2);
    if (sameAccount)
      await seed(db, (q) =>
        q.orm
          .update(q.t.agentAccountBinding)
          .set({ accountId: source.accountId })
          .where(eq(q.t.agentAccountBinding.id, target.id)),
      );
    if (agent !== "opencode")
      await seed(db, (q) =>
        q.orm.insert(q.t.agentSessionSnapshot).values({
          runId,
          generation: 1,
          itemId: pinned[0]!,
          workspaceId: workspace.id,
          runnerId: hetzner1,
          ownerUserId: userId,
          agent,
          agentVersion: "2.1.7",
          sessionId: "agent-session",
          workspacePath: "/var/lib/paws-agent/work/pinned",
          commitSha: "2".repeat(40),
          turn: 1,
          sizeBytes: 10,
          sealedSize: 10,
          sha256: "0".repeat(64),
          status,
          createdAt: NOW,
          ...(status === "sealed" ? { sealedAt: NOW } : {}),
        }),
      );
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runnerCommand).values({
          id: `command-${runId}`,
          runnerId: hetzner1,
          runId,
          generation: 1,
          kind: "run",
          envelope: {},
          expiresAt: NOW,
          acknowledgedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({
          commandId: `command-${runId}`,
          workspaceId: workspace.id,
          runnerId: hetzner1,
          agent,
          accountId: source.accountId,
          bindingId: source.id,
          named: 1,
          recordedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.runnerAgent).values(
          [hetzner1, hetzner2].map((runnerId) => ({
            runnerId,
            agent,
            version: "2.1.7",
            status: "current",
            reportedAt: NOW,
          })),
        ),
    );
    for (const runnerId of [hetzner1, hetzner2]) await offerFixtureModels(db, runnerId, agent, []);
  };
  return { db, pass, hetzner1, hetzner2, runId, storeSession };
}

const slotMove = (db: Db, itemId = "pinned") => db.run((q) => runnerSlotMoveSteps(q, itemId));
const thoughts = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({ key: q.t.outbox.idempotencyKey })
        .from(q.t.outbox)
        .where(eq(q.t.outbox.op, "activity")),
    ),
  );

for (const snapshot of [false, true])
  test(`admission prefers a free runner ${snapshot ? "immediately with a snapshot" : "after the session grace period"}`, async () => {
    const { db, pass, hetzner2, storeSession } = await pinnedToFullRunner(true, ["pinned"], {
      legacyPin: false,
    });
    if (snapshot) await storeSession();
    else expect(await pass(NOW)).toEqual([]);
    const at = snapshot ? NOW : NOW + 2 * MINUTE;
    expect(await pass(at)).toEqual(["pinned"]);
    expect(
      (await schedulerRunnerSlots(db, at)).find((slot) => slot.itemId === "pinned")?.runnerId,
    ).toBe(hetzner2);
    expect(await slotMove(db)).toBeNull();
  });

test("a pinned item that waited 3 minutes moves to a free runner; at 1 minute it stays", async () => {
  const { db, pass, hetzner1, hetzner2, runId } = await pinnedToFullRunner(true);
  const journaled: string[] = [];
  const restore = setJournalSink((line) => journaled.push(line));
  try {
    expect(await pass(NOW)).toEqual([]);
    expect(await pass(NOW + MINUTE)).toEqual([]);
    expect(await slotMove(db)).toBeNull();
    expect((await listItemHolds(db)).find((hold) => hold.itemId === "pinned")?.blockers).toEqual([
      "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
    ]);

    expect(await pass(NOW + 3 * MINUTE)).toEqual(["pinned"]);
  } finally {
    restore();
  }
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + 3 * MINUTE });
  expect(
    (await schedulerRunnerSlots(db, NOW + 3 * MINUTE)).find((row) => row.itemId === "pinned")
      ?.runnerId,
  ).toBe(hetzner2);
  expect(journaled.filter((line) => line.includes("waiting for a slot"))).toEqual([
    "moved pinned from hetzner-01 to hetzner-02 after 3 minutes waiting for a slot",
  ]);
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(1);
});

test("a pinned item with no free runner stays pinned past 2 minutes", async () => {
  const { db, pass } = await pinnedToFullRunner(false);
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 3 * MINUTE)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
  expect((await listItemHolds(db)).find((hold) => hold.itemId === "pinned")?.blockers).toEqual([
    "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
  ]);
});

test("an item moves at most once an hour", async () => {
  const { db, pass, hetzner1, runId } = await pinnedToFullRunner(true);
  const earlier = { runId: "earlier-run", fromRunnerId: hetzner1, movedAt: NOW - 10 * MINUTE };
  await seed(db, (q) => q.orm.insert(q.t.runnerSlotMove).values({ itemId: "pinned", ...earlier }));
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 31 * MINUTE)).toEqual([]);
  expect(await slotMove(db)).toEqual(earlier);

  expect(await pass(NOW + 51 * MINUTE)).toEqual(["pinned"]);
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + 51 * MINUTE });
});

test("two pinned items and one free slot: only the item admitted there moves", async () => {
  const { db, pass, hetzner2 } = await pinnedToFullRunner(true, ["pinned", "second"]);
  expect(await pass(NOW)).toEqual([]);
  const admitted = await pass(NOW + 3 * MINUTE);
  expect(admitted).toHaveLength(1);
  const [moved] = admitted as [string];
  const stayed = moved === "pinned" ? "second" : "pinned";
  expect((await slotMove(db, moved))?.movedAt).toBe(NOW + 3 * MINUTE);
  expect(await slotMove(db, stayed)).toBeNull();
  expect(
    (await schedulerRunnerSlots(db, NOW + 3 * MINUTE)).find((row) => row.itemId === moved)
      ?.runnerId,
  ).toBe(hetzner2);
  expect((await listItemHolds(db)).find((hold) => hold.itemId === stayed)?.blockers).toEqual([
    "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
  ]);
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(1);
});

test("an item a later admission check holds back records and announces no move", async () => {
  const { db, pass } = await pinnedToFullRunner(true);
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 3 * MINUTE, 1)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
  expect((await thoughts(db)).filter(({ key }) => key.startsWith("slot-move:"))).toHaveLength(0);
});

const journaledMoves = async (run: () => Promise<unknown>) => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await run();
  } finally {
    restore();
  }
  return lines.filter((line) => line.startsWith("moved "));
};

test("with moving stored sessions on, a stored Claude session moves to a free runner at once", async () => {
  const { db, pass, hetzner1, hetzner2, runId, storeSession } = await pinnedToFullRunner(true);
  await storeSession();
  expect(await pass(NOW, undefined, true)).toEqual([]);
  const lines = await journaledMoves(async () =>
    expect(await pass(NOW + MINUTE, undefined, true)).toEqual(["pinned"]),
  );
  expect(lines).toEqual([
    "moved pinned from hetzner-01: its session is stored and hetzner-02 is free",
  ]);
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + MINUTE });
  expect(
    (await schedulerRunnerSlots(db, NOW + MINUTE)).find((row) => row.itemId === "pinned")?.runnerId,
  ).toBe(hetzner2);
});

const WAITS = [
  ["the switch is off", {}, {}, false],
  ["the free runner is signed in to another account", {}, { sameAccount: false }, true],
  ["the session is OpenCode's", { agent: "opencode" }, {}, true],
  ["the snapshot is still uploading", {}, { status: "uploading" }, true],
  ["there is no snapshot", {}, null, true],
] as const;

test.each(WAITS)("a pinned item waits 2 minutes when %s", async (_name, fixture, session, on) => {
  const { db, pass, storeSession } = await pinnedToFullRunner(true, ["pinned"], fixture);
  if (session) await storeSession(session);
  expect(await pass(NOW, undefined, on)).toEqual([]);
  expect(await pass(NOW + MINUTE, undefined, on)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
  const lines = await journaledMoves(async () =>
    expect(await pass(NOW + 3 * MINUTE, undefined, on)).toEqual(["pinned"]),
  );
  expect(lines).toEqual([
    "moved pinned from hetzner-01 to hetzner-02 after 3 minutes waiting for a slot",
  ]);
});

test("a stored session stays on its runner while that runner has a free slot", async () => {
  const fixture = await pinnedToFullRunner(true, ["pinned"], { pinnedSlots: 2 });
  await fixture.storeSession();
  expect(await fixture.pass(NOW, undefined, true)).toEqual(["pinned"]);
  expect(await slotMove(fixture.db)).toBeNull();
});

const movedTenMinutesAgo = async (fixture: Awaited<ReturnType<typeof pinnedToFullRunner>>) => {
  const earlier = {
    runId: "earlier-run",
    fromRunnerId: fixture.hetzner1,
    movedAt: NOW - 10 * MINUTE,
  };
  await seed(fixture.db, (q) =>
    q.orm.insert(q.t.runnerSlotMove).values({ itemId: "pinned", ...earlier }),
  );
  return earlier;
};

test("a stored session moved 10 minutes ago moves again to a free runner", async () => {
  const fixture = await pinnedToFullRunner(true);
  const { db, pass, hetzner1, hetzner2, runId, storeSession } = fixture;
  await storeSession();
  await movedTenMinutesAgo(fixture);
  expect(await pass(NOW, undefined, true)).toEqual([]);
  const lines = await journaledMoves(async () =>
    expect(await pass(NOW + MINUTE, undefined, true)).toEqual(["pinned"]),
  );
  expect(lines).toEqual([
    "moved pinned from hetzner-01: its session is stored and hetzner-02 is free",
  ]);
  expect(await slotMove(db)).toEqual({ runId, fromRunnerId: hetzner1, movedAt: NOW + MINUTE });
  expect(
    (await schedulerRunnerSlots(db, NOW + MINUTE)).find((row) => row.itemId === "pinned")?.runnerId,
  ).toBe(hetzner2);
});

test("a stored session moved 10 minutes ago moves again after the grace period", async () => {
  const fixture = await pinnedToFullRunner(false);
  await fixture.storeSession();
  await movedTenMinutesAgo(fixture);
  expect(await fixture.pass(NOW, undefined, true)).toEqual([]);
  expect(await fixture.pass(NOW + 5 * MINUTE, undefined, true)).toEqual([]);
  await recordRunnerCapacity(fixture.db, fixture.hetzner2, 2, undefined, undefined, NOW);
  expect(await fixture.pass(NOW + 6 * MINUTE, undefined, true)).toEqual(["pinned"]);
  expect((await slotMove(fixture.db))?.movedAt).toBe(NOW + 6 * MINUTE);
});

test("without a stored session an item moved 10 minutes ago waits for the hour", async () => {
  const fixture = await pinnedToFullRunner(true);
  const earlier = await movedTenMinutesAgo(fixture);
  expect(await fixture.pass(NOW, undefined, true)).toEqual([]);
  expect(await fixture.pass(NOW + 49 * MINUTE, undefined, true)).toEqual([]);
  expect(await slotMove(fixture.db)).toEqual(earlier);
  expect(await fixture.pass(NOW + 50 * MINUTE, undefined, true)).toEqual(["pinned"]);
  expect((await slotMove(fixture.db))?.movedAt).toBe(NOW + 50 * MINUTE);
});

test("a stored session moved 10 minutes ago stays while its runner has a free slot", async () => {
  const fixture = await pinnedToFullRunner(true, ["pinned"], { pinnedSlots: 2 });
  await fixture.storeSession();
  const earlier = await movedTenMinutesAgo(fixture);
  expect(await fixture.pass(NOW, undefined, true)).toEqual(["pinned"]);
  expect(await slotMove(fixture.db)).toEqual(earlier);
  expect(
    (await schedulerRunnerSlots(fixture.db, NOW)).find((row) => row.itemId === "pinned")?.runnerId,
  ).toBe(fixture.hetzner1);
});

test("an item restarted from the merge queue also moves after 2 minutes", async () => {
  const { db, pass, hetzner2 } = await pinnedToFullRunner(true);
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values({
      itemId: "pinned",
      version: 99,
      at: NOW,
      fromState: "merge_queue",
      toState: "queued",
      event: "restart",
      kind: "restart",
      reason: "conflict",
    }),
  );
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + MINUTE)).toEqual([]);
  expect(await pass(NOW + 3 * MINUTE)).toEqual(["pinned"]);
  expect(
    (await schedulerRunnerSlots(db, NOW + 3 * MINUTE)).find((row) => row.itemId === "pinned")
      ?.runnerId,
  ).toBe(hetzner2);
});

test("a reviewer or checks turn for a merge-queue item stays pinned past 2 minutes", async () => {
  const { db, pass } = await pinnedToFullRunner(true);
  await seed(db, async (q) => {
    await q.orm
      .update(q.t.workItem)
      .set({ state: "verifying" })
      .where(eq(q.t.workItem.id, "pinned"));
    await q.orm
      .insert(q.t.mergeQueueEntry)
      .values({ itemId: "pinned", repository: "acme/widgets", readyAt: NOW - MINUTE });
  });
  expect(await pass(NOW)).toEqual([]);
  expect(await pass(NOW + 3 * MINUTE)).toEqual([]);
  expect(await slotMove(db)).toBeNull();
});
