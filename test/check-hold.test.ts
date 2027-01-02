import { placeAllWork } from "./place-work";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readAlerts } from "../src/alerts";
import type { GateResult } from "../src/closeout";
import { JOB_KIND } from "../src/core";
import {
  claimNextJobSteps,
  getWorkItem,
  insertQueuedItem,
  listCheckHoldsSteps,
  listJobs,
  listWaitsSteps,
  type Db,
} from "../src/db";
import { CHECK_HOLD_RECHECK_MS, liftCheckHoldsSteps } from "../src/intake";
import { checkHoldParkedSteps, holdForCheckSteps } from "../src/loop/check-hold";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = 100 * 60_000;
const MIN = 60_000;
const REPO = "acme/widgets";
const MISSING = 'probe exited 2: Executable not found in $PATH: "rulecheck"';
const LINE = `Closeout check \`rules\` fails the same way on several items: ${MISSING}. Paws re-checks it every 10 minutes.`;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function database(ids: string[]): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  for (const [n, id] of ids.entries()) await insertQueuedItem(db, { id, now: n + 1 });
  await placeAllWork(db, "verifying");
  return db;
}

type Check = [id: string, state: "passed" | "failed" | "missing", message?: string];

function gate(checks: Check[], digest = "policy-1"): GateResult {
  return {
    outcome: "fix_failed",
    taskId: "t",
    base: "b",
    head: "h",
    fixAttempts: 0,
    evaluations: 1,
    exitCode: 1,
    summary: "",
    ruleApprovals: checks.some(([id, state]) => id === "rules" && state === "failed")
      ? [{ id: "rules", summary: "Run Rulecheck", message: MISSING, feedback: MISSING }]
      : [],
    decision: {
      specVersion: "0.1",
      decision: "rejected",
      gate: "beforePR",
      base: "b",
      head: "h",
      candidate: {} as never,
      policy: { path: ".agents/closeout.yaml", digest, absent: false },
      items: checks.map(([id, state, message = ""]) => ({
        id,
        kind: id === "rules" ? "rule" : "command",
        state,
        message,
      })),
      warnings: [],
    },
  };
}

async function verdict(
  db: Db,
  id: string,
  checks: Check[],
  at: number,
  digest?: string,
  jobId?: number,
) {
  return db.transaction((q) =>
    holdForCheckSteps(q, id, {
      result: gate(checks, digest),
      repository: REPO,
      now: at,
      ...(jobId === undefined ? {} : { jobId }),
    }),
  );
}

const rules = (message = MISSING): Check[] => [
  ["rules", "failed", message],
  ["test", "missing", "no evidence for this candidate and policy"],
];
const holds = (db: Db) => db.run((q) => listCheckHoldsSteps(q));
const parked = async (db: Db) =>
  (await listJobs(db))
    .filter((job) => job.queue === JOB_KIND.reverify && job.status === "pending")
    .map((job) => [(job.payload as { itemId: string }).itemId, job.runAt]);

test("two items, three different texts or a spread past 30 minutes open no hold", async () => {
  const db = await database(["a1", "a2", "a3", "a4"]);
  await verdict(db, "a1", rules("1 test failed in src/a.ts: expected 1"), NOW);
  await verdict(db, "a2", rules("lint: unused variable foo"), NOW + MIN);
  await verdict(db, "a3", rules("timed out after 600 s waiting for bar"), NOW + 2 * MIN);
  await verdict(db, "a1", rules(), NOW + 3 * MIN);
  await verdict(db, "a2", rules(), NOW + 4 * MIN);
  expect(await verdict(db, "a4", rules(), NOW + 40 * MIN)).toBeNull();
  expect(await holds(db)).toEqual([]);
});

test("one held item re-checks every 10 minutes; its pass lifts the hold and re-runs the others", async () => {
  const db = await database(["a1", "a2", "a3", "a4"]);
  expect(await verdict(db, "a1", rules(), NOW)).toBeNull();
  expect(await verdict(db, "a2", rules(), NOW + MIN)).toBeNull();
  expect(await verdict(db, "a3", rules(), NOW + 2 * MIN)).toBe(LINE);
  expect(await holds(db)).toHaveLength(1);
  expect(
    await verdict(
      db,
      "a4",
      [
        ["rules", "failed", MISSING],
        ["test", "failed", "test failed"],
      ],
      NOW + 3 * MIN,
    ),
  ).toBeNull();
  expect(await parked(db)).toEqual([["a3", NOW + 2 * MIN + CHECK_HOLD_RECHECK_MS]]);
  expect(await verdict(db, "a4", rules(), NOW + 4 * MIN)).toBe(LINE);
  const due = NOW + 2 * MIN + CHECK_HOLD_RECHECK_MS;
  const park = async (id: string, at: number, jobId: number) => {
    const item = (await getWorkItem(db, id))!;
    const payload = { itemId: id, checkHold: `${REPO}\nrules` };
    return db.transaction((q) => checkHoldParkedSteps(q, item, payload, at, jobId));
  };
  expect(await park("a3", due - MIN, 0)).toBe(true);
  const probe = await db.transaction((q) =>
    claimNextJobSteps(q, { queues: [JOB_KIND.reverify], now: due, leaseMs: 30 * MIN }),
  );
  expect(probe?.payload).toMatchObject({ itemId: "a3" });
  expect(await park("a3", due, probe!.id)).toBe(false);
  expect(await park("a4", due + MIN, 0)).toBe(true);
  expect(await db.run((q) => listWaitsSteps(q))).toMatchObject([
    { itemId: "a3", reason: "check_hold", line: LINE, deadlineAt: NOW + 122 * MIN },
    { itemId: "a4", reason: "check_hold", line: LINE, deadlineAt: NOW + 124 * MIN },
  ]);
  expect(await park("a4", due + CHECK_HOLD_RECHECK_MS, 0)).toBe(true);
  expect((await parked(db)).filter(([id]) => id === "a4").at(-1)).toEqual([
    "a4",
    due + 2 * CHECK_HOLD_RECHECK_MS,
  ]);
  const alert = async () =>
    (await readAlerts(db, due)).find(({ id }) => id === `closeout_check_hold:${REPO}:rules`);
  expect(await alert()).toMatchObject({ severity: "critical", count: 3, since: NOW + 2 * MIN });
  const shown = await alert();
  await seed(db, (q) => q.orm.update(q.t.closeoutCheckHold).set({ line: "Zzyzx" }));
  expect(await alert()).toEqual(shown);
  await seed(db, (q) => q.orm.update(q.t.closeoutCheckHold).set({ line: LINE }));
  const releasedAt = due + CHECK_HOLD_RECHECK_MS + MIN;
  expect(
    await verdict(db, "a3", [["rules", "passed"]], releasedAt, undefined, probe!.id),
  ).toBeNull();
  expect(await holds(db)).toEqual([]);
  expect(await alert()).toBeUndefined();
  const released = (await listJobs(db)).filter(
    (job) => job.status === "pending" && job.runAt === releasedAt,
  );
  expect(released.map((job) => (job.payload as { itemId: string }).itemId).sort()).toEqual([
    "a4",
    "a4",
    "a4",
  ]);
  expect(released.every((job) => !("checkHold" in (job.payload as object)))).toBe(true);
});

test("a policy change on main or a new runner version lifts the hold", async () => {
  const db = await database(["a1", "a2", "a3", "a4"]);
  const open = async (at: number) => {
    for (const [n, id] of ["a1", "a2", "a3"].entries())
      await verdict(db, id, rules(), at + n * MIN);
    expect((await holds(db)).length).toBe(1);
  };
  await open(NOW);
  expect(await verdict(db, "a4", rules(), NOW + 5 * MIN, "policy-2")).toBeNull();
  expect(await holds(db)).toEqual([]);
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerHostStatus).values(
      ["1.0.0", "1.0.0", "2.0.0"].map((runnerVersion, index) => ({
        runnerId: `box-${index}`,
        runnerVersion,
        reportedAt: 0,
      })),
    ),
  );
  await open(NOW + 60 * MIN);
  await seed(db, (q) =>
    q.orm
      .update(q.t.runnerHostStatus)
      .set({ runnerVersion: "2.0.0" })
      .where(eq(q.t.runnerHostStatus.runnerId, "box-1")),
  );
  expect(await verdict(db, "a4", [["test", "passed"]], NOW + 70 * MIN)).toBeNull();
  expect(await holds(db)).toEqual([]);
  await open(NOW + 120 * MIN);
  await db.transaction((q) => liftCheckHoldsSteps(q, REPO, "an admin lifted it", NOW));
  expect(await holds(db)).toEqual([]);
});
