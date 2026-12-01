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
const REPO = "acme/widgets";
const ACP = "ACP child did not exit; refusing another prompt";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function failThree(pauses: StartupPauses, message = (n: number) => `${ACP} (run ${n})`) {
  for (const [n, itemId] of ["a1", "a2", "a3"].entries())
    pauses.failed({ repository: REPO, itemId, message: message(n), at: NOW + n * 60_000 });
}

test("three items failing to start with the same message pause the repository", () => {
  const pauses = new StartupPauses();
  failThree(pauses);
  expect(pauses.hold(REPO, "a4", NOW + 5 * 60_000)).toBe(startupPauseLine(`${ACP} (run 2)`));
  expect(pauses.hold("Acme/Widgets", "a4", NOW + 5 * 60_000)).not.toBeNull();
  expect(pauses.hold("acme/other", "b1", NOW + 5 * 60_000)).toBeNull();
  expect(startupPauseLine(ACP)).toBe(
    `Paused: ${ACP}. 3 items failed to start in 30 minutes; Paws tries one again every 30 minutes.`,
  );
});

test("two failures, three different messages, one item three times or a spread-out third don't pause", () => {
  const two = new StartupPauses();
  for (const itemId of ["a1", "a2"])
    two.failed({ repository: REPO, itemId, message: ACP, at: NOW });
  expect(two.hold(REPO, "a4", NOW)).toBeNull();

  const different = new StartupPauses();
  failThree(different, (n) => ["ACP child did not exit", "ENOSPC", "Remote run timed out"][n]!);
  expect(different.hold(REPO, "a4", NOW)).toBeNull();

  const same = new StartupPauses();
  for (let n = 0; n < 3; n++)
    same.failed({ repository: REPO, itemId: "a1", message: ACP, at: NOW });
  expect(same.hold(REPO, "a4", NOW)).toBeNull();

  const spread = new StartupPauses();
  spread.failed({ repository: REPO, itemId: "a1", message: ACP, at: NOW });
  spread.failed({ repository: REPO, itemId: "a2", message: ACP, at: NOW + 1 });
  spread.failed({
    repository: REPO,
    itemId: "a3",
    message: ACP,
    at: NOW + STARTUP_PAUSE_WINDOW_MS,
  });
  expect(spread.hold(REPO, "a4", NOW + STARTUP_PAUSE_WINDOW_MS)).toBeNull();
});

test("one item probes every 30 minutes; a failed probe keeps the pause and a started one lifts it", () => {
  const pauses = new StartupPauses();
  failThree(pauses);
  const paused = NOW + 2 * 60_000;
  const due = paused + STARTUP_PROBE_EVERY_MS;
  expect(pauses.hold(REPO, "a1", due - 1)).not.toBeNull();
  expect(pauses.hold(REPO, "a1", due)).toBeNull();
  expect(pauses.hold(REPO, "a2", due)).not.toBeNull();
  expect(pauses.hold(REPO, "a1", due + 1)).toBeNull();

  pauses.failed({ repository: REPO, itemId: "a1", message: ACP, at: due + 60_000 });
  expect(pauses.hold(REPO, "a1", due + 2 * 60_000)).not.toBeNull();
  const next = due + 60_000 + STARTUP_PROBE_EVERY_MS;
  expect(pauses.hold(REPO, "a2", next)).toBeNull();
  pauses.started("a3");
  expect(pauses.hold(REPO, "a4", next)).not.toBeNull();
  pauses.started("a2");
  expect(pauses.hold(REPO, "a4", next)).toBeNull();
});

test("a new main commit lifts the pause and clears earlier failures", () => {
  const pauses = new StartupPauses();
  failThree(pauses);
  pauses.mainMoved("Acme/Widgets");
  expect(pauses.hold(REPO, "a4", NOW + 3 * 60_000)).toBeNull();
  pauses.failed({ repository: REPO, itemId: "a4", message: ACP, at: NOW + 4 * 60_000 });
  expect(pauses.hold(REPO, "a5", NOW + 4 * 60_000)).toBeNull();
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

test("a paused repository holds its queued items with one alert, keeps their retry and starts them once lifted", async () => {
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
    runAt: NOW + 60_000,
    now: NOW,
  });
  const pauses = new StartupPauses();
  expect(await workspaceDispatchPg(db, { now: NOW, pauses })).toEqual(
    expect.arrayContaining(["a1", "b1"]),
  );
  failThree(pauses);
  const at = NOW + 3 * 60_000;
  const line = startupPauseLine(`${ACP} (run 2)`);

  expect(await workspaceDispatchPg(db, { now: at, pauses })).toEqual([]);
  const holds = await listItemHolds(db);
  expect(holds).toEqual(
    ["a1", "a2", "a3", "a4"].map((itemId) => ({ itemId, reason: "paused", blockers: [line] })),
  );
  expect((await listJobs(db)).find((job) => job.id === retry)?.status).toBe("pending");

  const alerts = (await readAlerts(db, at)).filter((alert) => alert.id.startsWith("startup_pause"));
  expect(alerts).toEqual([
    {
      id: "startup_pause:acme/widgets",
      severity: "critical",
      title: "Paws paused new starts in acme/widgets; a1, a2, a3, a4 wait",
      detail: line,
      since: at,
      count: 4,
    },
  ]);

  const probe = NOW + 2 * 60_000 + STARTUP_PROBE_EVERY_MS;
  expect(await workspaceDispatchPg(db, { now: probe, pauses })).toEqual(["a1"]);
  const admitted = await db.run((q) => listSchedulerAdmissionsSteps(q));
  expect(admitted.find((row) => row.itemId === "a1")?.jobId).toBe(retry);
  expect(await workspaceDispatchPg(db, { now: probe + 1, pauses })).toEqual([]);

  pauses.started("a1");
  expect((await workspaceDispatchPg(db, { now: probe + 2, pauses })).sort()).toEqual([
    "a2",
    "a3",
    "a4",
  ]);
  expect(await listItemHolds(db)).toEqual([]);
});

test("a main commit lets the paused repository's items start", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await queued(db, [
    ["a4", "widgets"],
    ["a5", "widgets"],
  ]);
  const pauses = new StartupPauses();
  failThree(pauses);
  expect(await workspaceDispatchPg(db, { now: NOW + 3 * 60_000, pauses })).toEqual([]);
  pauses.mainMoved(REPO);
  expect((await workspaceDispatchPg(db, { now: NOW + 4 * 60_000, pauses })).sort()).toEqual([
    "a4",
    "a5",
  ]);
});
