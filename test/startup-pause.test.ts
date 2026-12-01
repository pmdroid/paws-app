import { afterEach, expect, test } from "bun:test";
import { readAlerts } from "../src/alerts";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  insertQueuedItem,
  listItemHolds,
  listJobs,
  listSchedulerAdmissionsSteps,
  type Db,
} from "../src/db";
import {
  STARTUP_PAUSE_WINDOW_MS,
  STARTUP_PROBE_EVERY_MS,
  StartupPauses,
  startupPauseLine,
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

function fail(
  pauses: StartupPauses,
  items: string[],
  message = (n: number) => `${ACP} (run ${n})`,
) {
  for (const [n, itemId] of items.entries())
    pauses.failed({ repository: REPO, itemId, message: message(n), at: NOW + n * MIN });
  return pauses;
}

test("three items failing to start with the same message pause only their repository", () => {
  const pauses = fail(new StartupPauses(), ["a1", "a2", "a3"]);
  expect(pauses.hold("Acme/Widgets", "a4", NOW + 5 * MIN)).toBe(LINE);
  expect(pauses.hold("acme/other", "b1", NOW + 5 * MIN)).toBeNull();
  expect(startupPauseLine(ACP)).toBe(
    `Paused: ${ACP}. 3 items failed to start in 30 minutes; Paws tries one again every 30 minutes.`,
  );
});

test("two failures, different messages, one item three times or a spread-out third don't pause", () => {
  const messages = ["ACP child did not exit", "ENOSPC", "Remote run timed out"];
  for (const pauses of [
    fail(new StartupPauses(), ["a1", "a2"]),
    fail(new StartupPauses(), ["a1", "a2", "a3"], (n) => messages[n]!),
    fail(new StartupPauses(), ["a1", "a1", "a1"]),
  ])
    expect(pauses.hold(REPO, "a4", NOW + 5 * MIN)).toBeNull();
  const spread = fail(new StartupPauses(), ["a1", "a2"], () => ACP);
  spread.failed({
    repository: REPO,
    itemId: "a3",
    message: ACP,
    at: NOW + STARTUP_PAUSE_WINDOW_MS,
  });
  expect(spread.hold(REPO, "a4", NOW + STARTUP_PAUSE_WINDOW_MS)).toBeNull();
});

test("one probe at a time every 30 minutes; a failed probe keeps the pause, a started one lifts it", () => {
  const pauses = fail(new StartupPauses(), ["a1", "a2", "a3"]);
  expect(pauses.hold(REPO, "a1", DUE - 1)).not.toBeNull();
  expect(pauses.hold(REPO, "a1", DUE)).toBeNull();
  expect(pauses.hold(REPO, "a2", DUE)).not.toBeNull();
  expect(pauses.hold(REPO, "a2", DUE + STARTUP_PROBE_EVERY_MS)).not.toBeNull();
  pauses.failed({ repository: REPO, itemId: "a1", message: ACP, at: DUE + MIN });
  expect(pauses.hold(REPO, "a1", DUE + 2 * MIN)).not.toBeNull();
  const next = DUE + MIN + STARTUP_PROBE_EVERY_MS;
  expect(pauses.hold(REPO, "a2", next)).toBeNull();
  pauses.keep(new Set(["a2", "a3"]));
  pauses.started("a3");
  expect(pauses.hold(REPO, "a4", next)).not.toBeNull();
  pauses.started("a2");
  expect(pauses.hold(REPO, "a4", next)).toBeNull();
});

test("a probe that leaves the queue without a result frees the next probe at its time", () => {
  const pauses = fail(new StartupPauses(), ["a1", "a2", "a3"]);
  expect(pauses.hold(REPO, "a1", DUE)).toBeNull();
  pauses.keep(new Set(["a2"]));
  expect(pauses.hold(REPO, "a2", DUE + STARTUP_PROBE_EVERY_MS - 1)).not.toBeNull();
  expect(pauses.hold(REPO, "a2", DUE + STARTUP_PROBE_EVERY_MS)).toBeNull();
});

async function queued(db: Db, items: [string, string][]) {
  for (const [n, [id]] of items.entries()) await insertQueuedItem(db, { id, now: n + 1 });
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
}

async function pauseAlerts(db: Db, now: number) {
  return (await readAlerts(db, now)).filter((alert) => alert.id.startsWith("startup_pause"));
}

test("a paused repository holds its queued items with one alert, keeps their retry and starts them after a probe", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await queued(db, [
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
  const pauses = new StartupPauses();
  expect(await workspaceDispatchPg(db, { now: NOW, pauses })).toContain("b1");
  fail(pauses, ["a1", "a2", "a3"]);

  expect(await workspaceDispatchPg(db, { now: NOW + 3 * MIN, pauses })).toEqual([]);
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

  expect(await workspaceDispatchPg(db, { now: DUE, pauses })).toEqual(["a1"]);
  const admitted = await db.run((q) => listSchedulerAdmissionsSteps(q));
  expect(admitted.find((row) => row.itemId === "a1")?.jobId).toBe(retry);
  expect(await workspaceDispatchPg(db, { now: DUE + STARTUP_PROBE_EVERY_MS, pauses })).toEqual([]);

  pauses.started("a1");
  const later = DUE + STARTUP_PROBE_EVERY_MS + 1;
  expect((await workspaceDispatchPg(db, { now: later, pauses })).sort()).toEqual([
    "a2",
    "a3",
    "a4",
  ]);
  expect(await listItemHolds(db)).toEqual([]);
  expect(await pauseAlerts(db, later)).toEqual([]);
});

test("a pause with nothing queued still alerts, and a main commit lifts it", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const pauses = fail(new StartupPauses(), ["a1", "a2", "a3"]);
  await workspaceDispatchPg(db, { now: NOW + 3 * MIN, pauses });
  expect(await pauseAlerts(db, NOW + 3 * MIN)).toEqual([
    {
      id: "startup_pause:acme/widgets",
      severity: "critical",
      title: "Paws paused new starts in acme/widgets",
      detail: LINE,
      since: NOW + 2 * MIN,
    },
  ]);
  await queued(db, [
    ["a4", "widgets"],
    ["a5", "widgets"],
  ]);
  expect(await workspaceDispatchPg(db, { now: NOW + 4 * MIN, pauses })).toEqual([]);
  pauses.mainMoved(REPO);
  expect((await workspaceDispatchPg(db, { now: NOW + 5 * MIN, pauses })).sort()).toEqual([
    "a4",
    "a5",
  ]);
  expect(await pauseAlerts(db, NOW + 5 * MIN)).toEqual([]);
});
