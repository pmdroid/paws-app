import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  confirmRunnerWorkTeardownSteps,
  enqueueJob,
  getRun,
  getWorkItem,
  insertRunSteps,
  listJobs,
  runnerStandingSteps,
  sessionActivitySteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
} from "../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
  issueVmSpendSteps,
  recordIssueVmSteps,
  type IssueVmDriver,
} from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = Date.UTC(2026, 11, 28);
const MINUTE = 60_000;
const ITEM = "PAS-1";
const TURN_MS = 30 * MINUTE;

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type World = {
  db: Db;
  clock: { t: number };
  driver: ReturnType<typeof createFakeIssueVmDriver>;
  reach: { up: boolean; refuses: boolean };
  lines: string[];
  sweep: () => Promise<void>;
  restart: () => void;
};

async function world(): Promise<World> {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, ITEM, NOW);
  const lines: string[] = [];
  closers.push(setJournalSink((line) => lines.push(line)));
  const clock = { t: NOW };
  const fake = createFakeIssueVmDriver();
  const reach = { up: true, refuses: false };
  const answers = <T>(run: () => Promise<T>) =>
    reach.up ? run() : Promise.reject(new Error("The provider does not answer"));
  const driver: IssueVmDriver = {
    ...fake,
    wake: (name, call) => answers(() => fake.wake(name, call)),
    delete: (name, call) => answers(() => fake.delete(name, call)),
    reconcile: (name, call) => answers(() => fake.reconcile(name, call)),
    present: (name) => answers(() => Promise.resolve(fake.vms.has(name))),
    sleep: (name, call) =>
      answers(() =>
        reach.refuses
          ? Promise.reject(new Error("The sign-in check failed"))
          : fake.sleep(name, call),
      ),
  };
  const start = () => createIssueVmSweep(db, { drivers: { boat: driver }, now: () => clock.t });
  let sweep = start();
  return {
    db,
    clock,
    driver: fake,
    reach,
    lines,
    sweep: () => sweep(),
    restart: () => void (sweep = start()),
  };
}

const vms = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.createdAt))) as Promise<
    IssueVm[]
  >;

const setState = (db: Db, state: string) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, ITEM)));

async function sweepUntil(w: World, until: number) {
  while (w.clock.t < until) {
    w.clock.t = Math.min(until, w.clock.t + MINUTE);
    await w.sweep();
  }
}

async function awakeVm(w: World, tokenHash: string | null = "token-hash") {
  await setState(w.db, "running");
  const id = await w.db.run((q) =>
    recordIssueVmSteps(q, {
      workspaceId: "ws",
      itemId: ITEM,
      memberUserId: "owner",
      provider: "boat",
      now: w.clock.t,
    }),
  );
  await w.sweep();
  await seed(w.db, (q) =>
    q.orm.insert(q.t.runner).values({
      id: "vm-runner",
      workspaceId: "ws",
      ownerUserId: "owner",
      name: "vm-runner",
      status: "active",
      createdAt: NOW,
      lastSeenAt: w.clock.t,
      tokenHash,
    }),
  );
  await w.db.run((q) => setIssueVmRunnerSteps(q, { id, runnerId: "vm-runner" }));
  expect(await vms(w.db)).toMatchObject([{ id, state: "awake" }]);
  return id;
}

async function turn(w: World, command = "turn-1") {
  const expiresAt = w.clock.t + TURN_MS;
  const run = await w.db.run((q) =>
    insertRunSteps(q, { itemId: ITEM, now: w.clock.t, agent: "claude" }),
  );
  await seed(
    w.db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ currentRunId: run.id, state: "running" })
        .where(eq(q.t.workItem.id, ITEM)),
    (q) =>
      q.orm.insert(q.t.runnerCommand).values({
        id: command,
        runnerId: "vm-runner",
        runId: run.id,
        generation: 1,
        kind: "run",
        envelope: {},
        expiresAt,
      }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId: "vm-runner",
        workspaceId: "ws",
        generation: 1,
        runnerFence: 0,
        commandId: command,
        // Why: A runner that still says its turn goes on keeps the lease alive.
        leaseUntil: expiresAt + 60 * MINUTE,
      }),
  );
  return { runId: run.id, command, expiresAt };
}

const notes = async (db: Db) => {
  const item = (await getWorkItem(db, ITEM))!;
  const entries = await db.run((q) =>
    sessionActivitySteps(q, { itemId: ITEM, sessionIds: [item.sessionId] }),
  );
  return entries.map((entry) => entry.body);
};

const overtimeLines = (w: World) => w.lines.filter((line) => line.includes("issue_vm_overtime "));

const place = (w: World) =>
  w.db.transaction((q) =>
    issueVmPlacementSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: ITEM,
      providers: ["boat"],
      now: w.clock.t,
      repository: {
        kind: "repository",
        source: { name: "test/repo", read: () => ({ packages: [] }) },
      },
    }),
  );

test("a runner that never reports a result loses its VM 10 minutes after the command expired", async () => {
  const w = await world();
  const id = await awakeVm(w);
  const { runId, expiresAt } = await turn(w);
  await sweepUntil(w, expiresAt + 10 * MINUTE - 1);
  expect(await vms(w.db)).toMatchObject([{ id, state: "awake" }]);
  expect(await getRun(w.db, runId)).toMatchObject({ status: "active" });

  w.clock.t += 1;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
  expect(await w.db.run((q) => runnerStandingSteps(q, "vm-runner"))).toMatchObject({
    status: "revoked",
  });
  expect(await getRun(w.db, runId)).toMatchObject({ status: "lost" });
  expect(await getWorkItem(w.db, ITEM)).toMatchObject({ state: "recovering" });
  expect((await listJobs(w.db)).filter(({ status }) => status === "pending")).toMatchObject([
    { queue: JOB_KIND.resume, payload: { itemId: ITEM, runId, reason: "transient_failure" } },
  ]);
  expect(await notes(w.db)).toEqual([
    "The VM gave no result 10 minutes after its turn's time was over, so Paws deleted it.",
  ]);
  expect(overtimeLines(w)).toEqual([
    `issue_vm_overtime vm=${id} item=${ITEM} rule=turn minutes=10`,
  ]);

  await place(w);
  await w.sweep();
  const [, next] = await vms(w.db);
  expect(next).toMatchObject({ itemId: ITEM, state: "awake" });
  expect(next!.id).not.toBe(id);
});

test("a stopped turn whose end the runner never confirms loses its VM too", async () => {
  const w = await world();
  const id = await awakeVm(w);
  const { runId, expiresAt } = await turn(w);
  await seed(w.db, (q) =>
    q.orm
      .update(q.t.runnerWork)
      .set({ endedAt: expiresAt - MINUTE })
      .where(eq(q.t.runnerWork.runId, runId)),
  );
  await enqueueJob(w.db, {
    queue: JOB_KIND.resume,
    jobKey: "parked",
    payload: {
      itemId: ITEM,
      runId,
      capacityWait: { since: expiresAt, attempt: 1, runnerIds: ["vm-runner"] },
    },
    runAt: expiresAt + 60 * MINUTE,
    now: expiresAt,
  });
  await sweepUntil(w, expiresAt + 10 * MINUTE - 1);
  expect(await vms(w.db)).toMatchObject([{ id, state: "awake" }]);
  w.clock.t += 1;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
  expect(await listJobs(w.db)).toMatchObject([
    { jobKey: "parked", status: "pending", runAt: w.clock.t },
  ]);
});

test.each(["result", "confirmed stop", "newer turn"])(
  "a VM whose turn ended in time stays: %s",
  async (end) => {
    const w = await world();
    const id = await awakeVm(w);
    const { runId, command, expiresAt } = await turn(w);
    if (end === "result")
      await seed(w.db, (q) =>
        q.orm
          .insert(q.t.runnerResult)
          .values({ runId, generation: 1, commandId: command, payload: {}, receivedAt: NOW }),
      );
    else
      await w.db.run(function* (q) {
        yield* q.exec(
          q.orm
            .update(q.t.runnerWork)
            .set({ endedAt: w.clock.t })
            .where(eq(q.t.runnerWork.runId, runId)),
        );
        if (end === "confirmed stop")
          yield* confirmRunnerWorkTeardownSteps(q, {
            runnerId: "vm-runner",
            runId,
            generation: 1,
            commandId: command,
            at: w.clock.t,
          });
      });
    if (end === "newer turn") {
      w.clock.t = expiresAt - MINUTE;
      await turn(w, "turn-2");
    }
    await sweepUntil(w, expiresAt + 15 * MINUTE);
    expect(await vms(w.db)).toMatchObject([{ id, state: "awake" }]);
    expect(overtimeLines(w)).toEqual([]);
  },
);

test.each(["completed", "awaiting_input"])(
  "a VM that always refuses to sleep after %s work is deleted after 30 minutes",
  async (state) => {
    const w = await world();
    const id = await awakeVm(w);
    w.reach.refuses = true;
    await setState(w.db, state);
    await w.sweep();
    const since = w.clock.t;
    await sweepUntil(w, since + 30 * MINUTE - 1);
    expect((await vms(w.db))[0]).toMatchObject({ id, want: "asleep", wantAt: since });
    expect(["awake", "unknown"]).toContain((await vms(w.db))[0]!.state);

    w.clock.t += 1;
    await w.sweep();
    expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
    expect(await notes(w.db)).toEqual([
      "The VM stayed awake 30 minutes after its work was done, so Paws deleted it.",
    ]);
    expect(overtimeLines(w)).toEqual([
      `issue_vm_overtime vm=${id} item=${ITEM} rule=sleep minutes=30`,
    ]);
    expect(await getWorkItem(w.db, ITEM)).toMatchObject({ state });

    const awake = await w.db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
    expect(awake).toMatchObject([{ issueVmId: id, startedAt: NOW, endedAt: w.clock.t }]);
    const spend = () => w.db.run((q) => issueVmSpendSteps(q, { workspaceId: "ws", at: w.clock.t }));
    const { spentUsd } = await spend();
    expect(spentUsd).toBeGreaterThan(0);
    w.clock.t += 60 * MINUTE;
    expect((await spend()).spentUsd).toBe(spentUsd);
  },
);

test("a VM that sleeps at the second try stays", async () => {
  const w = await world();
  const id = await awakeVm(w);
  w.reach.refuses = true;
  await setState(w.db, "awaiting_input");
  await w.sweep();
  w.reach.refuses = false;
  await sweepUntil(w, w.clock.t + 40 * MINUTE);
  expect(await vms(w.db)).toMatchObject([{ id, state: "asleep" }]);
  expect(overtimeLines(w)).toEqual([]);
});

test("a VM that is wanted awake again starts a new half hour at its next sleep", async () => {
  const w = await world();
  const id = await awakeVm(w);
  w.reach.refuses = true;
  await setState(w.db, "awaiting_input");
  await w.sweep();
  await sweepUntil(w, w.clock.t + 25 * MINUTE);
  await setState(w.db, "running");
  await w.sweep();
  await setState(w.db, "awaiting_input");
  await sweepUntil(w, w.clock.t + 25 * MINUTE);
  expect(await vms(w.db)).toMatchObject([{ id, want: "asleep", deletedAt: null }]);
});

test.each(["turn", "sleep"])(
  "nothing is deleted for %s overtime until the provider has answered for the whole time",
  async (rule) => {
    const w = await world();
    const id = await awakeVm(w);
    const limit = (rule === "turn" ? 10 : 30) * MINUTE;
    if (rule === "turn") await sweepUntil(w, (await turn(w)).expiresAt);
    else {
      await setState(w.db, "completed");
      w.reach.refuses = true;
    }
    w.reach.up = false;
    await sweepUntil(w, w.clock.t + 60 * MINUTE);
    expect(await vms(w.db)).toMatchObject([{ id, answersSince: null, deletedAt: null }]);

    // Why: A Paws that was off for the rest of the outage hasn't seen the provider answer either.
    w.restart();
    w.clock.t += 60 * MINUTE;
    w.reach.up = true;
    await w.sweep();
    const answered = w.clock.t;
    expect(await vms(w.db)).toMatchObject([{ id, answersSince: answered, deletedAt: null }]);
    await sweepUntil(w, answered + limit - 1);
    expect(await vms(w.db)).toMatchObject([{ id, deletedAt: null }]);
    w.clock.t += 1;
    await w.sweep();
    expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
    expect(overtimeLines(w)).toHaveLength(1);
  },
);

test.each(["turn", "sleep"])("a restart of Paws keeps the time of %s overtime", async (rule) => {
  const w = await world();
  const id = await awakeVm(w);
  const limit = (rule === "turn" ? 10 : 30) * MINUTE;
  let since = w.clock.t;
  if (rule === "turn") since = (await turn(w)).expiresAt;
  else {
    await setState(w.db, "completed");
    w.reach.refuses = true;
    await w.sweep();
  }
  while (w.clock.t < since + limit - MINUTE) {
    w.restart();
    await sweepUntil(w, w.clock.t + MINUTE);
  }
  expect(await vms(w.db)).toMatchObject([{ id, deletedAt: null }]);
  w.restart();
  w.clock.t = since + limit;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
});

test("a VM from before the update counts from the first sweep after it", async () => {
  const w = await world();
  const id = await awakeVm(w);
  w.reach.refuses = true;
  await setState(w.db, "completed");
  await seed(w.db, (q) =>
    q.orm.update(q.t.issueVm).set({ want: "asleep", wantAt: null, answersSince: null }),
  );
  await w.sweep();
  const since = w.clock.t;
  expect(await vms(w.db)).toMatchObject([{ id, wantAt: since }]);
  await sweepUntil(w, since + 29 * MINUTE);
  expect(await vms(w.db)).toMatchObject([{ id, deletedAt: null }]);
  await sweepUntil(w, since + 32 * MINUTE);
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
});

const TOKEN_NOTE = "This VM's runner is from before the update, so Paws deleted it.";

test.each(["queued", "running", "verifying"])(
  "a VM whose runner has no token is deleted at the next sweep and its %s item gets a new one",
  async (state) => {
    const w = await world();
    const id = await awakeVm(w, null);
    const open = state === "queued" ? null : await turn(w);
    if (state === "verifying")
      await seed(w.db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            state,
            checkpoint: { phase: "verifying", baseSha: "base", wipCommit: "a".repeat(40) },
          })
          .where(eq(q.t.workItem.id, ITEM)),
      );
    else await setState(w.db, state);
    await w.sweep();

    expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
    expect(await w.db.run((q) => runnerStandingSteps(q, "vm-runner"))).toMatchObject({
      status: "revoked",
    });
    expect(await notes(w.db)).toEqual([TOKEN_NOTE]);
    expect(overtimeLines(w)).toEqual([
      `issue_vm_overtime vm=${id} item=${ITEM} rule=token minutes=0`,
    ]);
    if (open) {
      expect(await getRun(w.db, open.runId)).toMatchObject({ status: "lost" });
      expect((await listJobs(w.db)).filter(({ status }) => status === "pending")).toMatchObject([
        {
          queue: state === "verifying" ? JOB_KIND.reverify : JOB_KIND.resume,
          payload: { itemId: ITEM, runId: open.runId },
        },
      ]);
    }

    w.clock.t += 1;
    await place(w);
    await w.sweep();
    const [, next] = await vms(w.db);
    expect(next).toMatchObject({ itemId: ITEM, state: "awake" });
    expect(next!.id).not.toBe(id);
  },
);

test("a verifying item without an open turn loses a VM whose runner has no token, and its parked job runs", async () => {
  const w = await world();
  const id = await awakeVm(w, null);
  await setState(w.db, "verifying");
  await enqueueJob(w.db, {
    queue: JOB_KIND.reverify,
    jobKey: "parked",
    payload: {
      itemId: ITEM,
      capacityWait: { since: w.clock.t, attempt: 1, runnerIds: ["vm-runner"] },
    },
    runAt: w.clock.t + 60 * MINUTE,
    now: w.clock.t,
  });
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
  expect(await listJobs(w.db)).toMatchObject([
    { jobKey: "parked", status: "pending", runAt: w.clock.t },
  ]);
});

test("a VM whose runner has no token is deleted as soon as its provider answers again", async () => {
  const w = await world();
  const id = await awakeVm(w, null);
  w.reach.up = false;
  await sweepUntil(w, w.clock.t + 5 * MINUTE);
  expect(await vms(w.db)).toMatchObject([{ id, answersSince: null, deletedAt: null }]);
  w.reach.up = true;
  w.clock.t += MINUTE;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id, state: "deleted" }]);
});

test.each(["no runner row yet", "a runner row with a token"])(
  "a new VM stays: %s",
  async (runner) => {
    const w = await world();
    const id = await awakeVm(w);
    if (runner === "no runner row yet") {
      await seed(w.db, (q) => q.orm.update(q.t.issueVm).set({ runnerId: null }));
      await seed(w.db, (q) => q.orm.delete(q.t.runner));
    }
    await sweepUntil(w, w.clock.t + 5 * MINUTE);
    expect(await vms(w.db)).toMatchObject([{ id, state: "awake" }]);
    expect(overtimeLines(w)).toEqual([]);
  },
);
