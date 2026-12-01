import { afterEach, expect, test } from "bun:test";
import { readAlerts } from "../src/alerts";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  insertQueuedItem,
  listItemHolds,
  listJobs,
  listSchedulerAdmissionsSteps,
  listStartupPausesSteps,
  type Db,
} from "../src/db";
import {
  STARTUP_PAUSE_WINDOW_MS,
  STARTUP_PROBE_EVERY_MS,
  liftStartupPausesSteps,
  startupFailedSteps,
  startupPauseLine,
  startupPausedSteps,
} from "../src/intake";
import { seed } from "./pglite-fixtures";
import { workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";

const NOW = 10 * STARTUP_PAUSE_WINDOW_MS;
const MIN = 60_000;
const DUE = NOW + 2 * MIN + STARTUP_PROBE_EVERY_MS;
const REPO = "acme/widgets";
const ACP = "ACP child did not exit; refusing another prompt";
const LINE = startupPauseLine(`${ACP} (run 2)`);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function database(items: [string, string][] = []): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  for (const [n, [id]] of items.entries()) await insertQueuedItem(db, { id, now: n + 1 });
  if (items.length)
    await seed(db, (q) =>
      q.orm.insert(q.t.workItemRepository).values(
        items.map(([itemId, repo]) => ({
          itemId,
          owner: "acme",
          repo,
          remoteUrl: `https://github.com/acme/${repo}.git`,
        })),
      ),
    );
  return db;
}

async function fail(
  db: Db,
  items: string[],
  { message = (n: number) => `${ACP} (run ${n})`, at = NOW } = {},
) {
  for (const [n, itemId] of items.entries())
    await db.transaction((q) =>
      startupFailedSteps(q, { itemId, message: message(n), at: at + n * MIN }),
    );
}

const pauses = (db: Db) => db.run((q) => listStartupPausesSteps(q));
const pauseAlerts = async (db: Db, now: number) =>
  (await readAlerts(db, now)).filter((alert) => alert.id.startsWith("startup_pause"));

test("three items failing to start with the same message pause their repository; fewer or different don't", async () => {
  const db = await database(
    ["a1", "a2", "a3", "b1", "b2", "c1", "c2", "c3", "d1", "e1", "e2", "e3"].map((id) => [
      id,
      { a: "widgets", b: "two", c: "mixed", d: "same", e: "spread" }[id[0]!]!,
    ]),
  );
  const messages = ["ACP child did not exit", "ENOSPC", "Remote run timed out"];
  await fail(db, ["a1", "a2", "a3"]);
  await fail(db, ["b1", "b2"]);
  await fail(db, ["c1", "c2", "c3"], { message: (n) => messages[n]! });
  await fail(db, ["d1", "d1", "d1"]);
  await fail(db, ["e1", "e2"]);
  await fail(db, ["e3"], { at: NOW + STARTUP_PAUSE_WINDOW_MS + MIN });
  expect(await pauses(db)).toEqual([
    { repository: REPO, line: LINE, since: NOW + 2 * MIN, probeAt: DUE },
  ]);
  expect(startupPauseLine(ACP)).toBe(
    `Paused: ${ACP}. 3 items failed to start in 30 minutes; Paws tries one again every 30 minutes.`,
  );
});

test("a paused repository holds its queued items with one alert and keeps their retry; one start per probe", async () => {
  const db = await database([
    ["a1", "widgets"],
    ["a2", "widgets"],
    ["a3", "widgets"],
    ["a4", "widgets"],
    ["b1", "other"],
  ]);
  const retry = await enqueueJob(db, {
    queue: JOB_KIND.resume,
    payload: { itemId: "a1", reason: "transient_failure", retry: 2 },
    runAt: NOW + MIN,
    now: NOW,
  });
  expect(await workspaceDispatchPg(db, { now: NOW })).toContain("b1");
  await fail(db, ["a1", "a2", "a3"]);

  expect(await workspaceDispatchPg(db, { now: NOW + 3 * MIN })).toEqual([]);
  expect(await listItemHolds(db)).toEqual(
    ["a1", "a2", "a3", "a4"].map((itemId) => ({ itemId, reason: "paused", blockers: [LINE] })),
  );
  expect((await listJobs(db)).find((job) => job.id === retry)?.status).toBe("pending");
  expect(await pauseAlerts(db, NOW + 3 * MIN)).toEqual([
    {
      id: "startup_pause:acme/widgets",
      severity: "critical",
      title: "Paws paused new starts in acme/widgets; a1, a2, a3, a4 wait",
      detail: LINE,
      since: NOW + 2 * MIN,
      count: 4,
    },
  ]);

  const start = (now: number) => db.transaction((q) => startupPausedSteps(q, "a2", now));
  expect(await start(DUE - 1)).toBe(LINE);
  expect(await start(DUE)).toBeNull();
  expect(await start(DUE)).toBe(LINE);
  expect(await start(DUE + STARTUP_PROBE_EVERY_MS)).toBeNull();
  await fail(db, ["a1"], { at: DUE + STARTUP_PROBE_EVERY_MS + MIN });
  expect(await workspaceDispatchPg(db, { now: DUE + STARTUP_PROBE_EVERY_MS + 2 * MIN })).toEqual(
    [],
  );

  await db.transaction((q) => liftStartupPausesSteps(q, "acme/widgets", "a1 started"));
  const later = DUE + STARTUP_PROBE_EVERY_MS + 3 * MIN;
  expect((await workspaceDispatchPg(db, { now: later })).sort()).toEqual(["a1", "a2", "a3", "a4"]);
  const admitted = await db.run((q) => listSchedulerAdmissionsSteps(q));
  expect(admitted.find((row) => row.itemId === "a1")?.jobId).toBe(retry);
  expect(await listItemHolds(db)).toEqual([]);
  expect(await pauseAlerts(db, later)).toEqual([]);
});

test("a pause with nothing queued still alerts, and a main commit or a restart lifts it", async () => {
  const db = await database(["a1", "a2", "a3", "a4"].map((id) => [id, "widgets"]));
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ state: "recovering" }));
  await fail(db, ["a1", "a2", "a3"]);
  await workspaceDispatchPg(db, { now: NOW + 3 * MIN });
  expect(await pauseAlerts(db, NOW + 3 * MIN)).toEqual([
    {
      id: "startup_pause:acme/widgets",
      severity: "critical",
      title: "Paws paused new starts in acme/widgets",
      detail: LINE,
      since: NOW + 2 * MIN,
    },
  ]);
  await db.transaction((q) => liftStartupPausesSteps(q, "Acme/Widgets", "main moved"));
  expect(await pauseAlerts(db, NOW + 3 * MIN)).toEqual([]);
  await fail(db, ["a4"], { at: NOW + 4 * MIN });
  expect(await pauses(db)).toEqual([]);

  await fail(db, ["a1", "a2", "a3"], { at: NOW + 5 * MIN });
  await db.transaction((q) => liftStartupPausesSteps(q, null, "Paws started"));
  expect(await pauses(db)).toEqual([]);
});
