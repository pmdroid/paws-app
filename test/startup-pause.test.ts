import { deliverGitHub, verifiedFixture } from "./github-delivery";
import { openStoreWithAgents } from "./agent-facts";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readAlerts } from "../src/alerts";
import { JOB_KIND, type WorkItemState } from "../src/core";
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
  startupProbeStartedSteps,
} from "../src/intake";
import { mainCommitRepository } from "../src/loop";
import { seed } from "./pglite-fixtures";
import { workspaceDispatchPg } from "./fake-workspace";
import { pgliteServer, sqlRows, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const NOW = 10 * STARTUP_PAUSE_WINDOW_MS;
const MIN = 60_000;
const DUE = NOW + 2 * MIN + STARTUP_PROBE_EVERY_MS;
const REPO = "acme/widgets";
const ACP = "ACP child did not exit; refusing another prompt";
const LINE = startupPauseLine(`${ACP} (run 2)`);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function bind(db: Db, items: [string, string][]) {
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

async function database(items: string[] = ["a1", "a2", "a3", "a4"]): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  await bind(db, [...items.map((id): [string, string] => [id, "widgets"]), ["b1", "other"]]);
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

const setState = (db: Db, id: string, state: WorkItemState) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
const start = (db: Db, itemId: string, now: number) =>
  db.transaction((q) => startupPausedSteps(q, itemId, now));
const pauses = (db: Db) => db.run((q) => listStartupPausesSteps(q));
const pauseAlerts = async (db: Db, now: number) =>
  (await readAlerts(db, now)).filter((alert) => alert.id.startsWith("startup_pause"));

test("three items failing to start with the same message pause their repository; fewer or different don't", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const repos = { a: "widgets", b: "two", c: "mixed", d: "same", e: "spread" };
  await bind(
    db,
    ["a1", "a2", "a3", "b1", "b2", "c1", "c2", "c3", "d1", "e1", "e2", "e3"].map((id) => [
      id,
      repos[id[0] as keyof typeof repos],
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
    {
      repository: REPO,
      failures: [],
      line: LINE,
      since: NOW + 2 * MIN,
      probeAt: DUE,
      probeItemId: null,
    },
  ]);
  expect(startupPauseLine(ACP)).toBe(
    `Paused: ${ACP}. 3 items failed to start in 30 minutes; Paws tries one again every 30 minutes.`,
  );
});

test("a paused repository holds its queued items with one alert and keeps their retry until the probe starts", async () => {
  const db = await database();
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
      title: "Paws paused new starts in acme/widgets",
      detail: LINE,
      since: NOW + 2 * MIN,
    },
  ]);

  expect(await start(db, "a2", DUE - 1)).toBe(LINE);
  expect(await start(db, "a2", DUE)).toBeNull();
  await setState(db, "a2", "running");
  await fail(db, ["a2"], { at: DUE + MIN });
  await setState(db, "a2", "recovering");
  expect(await start(db, "a2", DUE + 2 * MIN)).toBe(LINE);
  const next = DUE + MIN + STARTUP_PROBE_EVERY_MS;
  expect(await start(db, "a1", next)).toBeNull();
  await db.transaction((q) => startupProbeStartedSteps(q, "a1"));
  expect((await workspaceDispatchPg(db, { now: next })).sort()).toEqual(["a1", "a3", "a4"]);
  const admitted = await db.run((q) => listSchedulerAdmissionsSteps(q));
  expect(admitted.find((row) => row.itemId === "a1")?.jobId).toBe(retry);
  expect(await listItemHolds(db)).toEqual([]);
  expect(await pauseAlerts(db, next)).toEqual([]);
});

test("an item already running when the pause began doesn't lift it with its first tool call", async () => {
  const db = await database(["a1", "a2", "a3", "r1"]);
  await setState(db, "r1", "running");
  await fail(db, ["a1", "a2", "a3"]);
  await db.transaction((q) => startupProbeStartedSteps(q, "r1"));
  expect(await pauses(db)).toHaveLength(1);
});

test("failures of the items' own VMs leave no trace, and one of a probe gives it back", async () => {
  const db = await database();
  const vmFault = (itemId: string, at: number) =>
    db.transaction((q) => startupFailedSteps(q, { itemId, message: ACP, at, vmFault: true }));
  for (const id of ["a1", "a2", "a3"]) await vmFault(id, NOW);
  expect(await sqlRows(db, "SELECT 1 FROM startup_pause")).toEqual([]);
  await fail(db, ["a1", "a2"]);
  expect(await pauses(db)).toEqual([]);
  await fail(db, ["a3"], { at: NOW + 2 * MIN });
  expect(await start(db, "a1", DUE)).toBeNull();
  await vmFault("a1", DUE + MIN);
  expect(await pauses(db)).toMatchObject([
    { probeItemId: null, probeAt: DUE + MIN + STARTUP_PROBE_EVERY_MS },
  ]);
});

test("the probe keeps its claim while its run lasts, past 30 minutes, and releases it when the run ends", async () => {
  const db = await database();
  await fail(db, ["a1", "a2", "a3"]);
  expect(await start(db, "a1", DUE)).toBeNull();
  await setState(db, "a1", "running");
  const later = DUE + 2 * STARTUP_PROBE_EVERY_MS;
  expect(await start(db, "a4", later)).toBe(LINE);
  expect(await workspaceDispatchPg(db, { now: later })).toEqual(["b1"]);
  await setState(db, "a1", "failed");
  expect(await start(db, "a4", later)).toBeNull();
});

test("two startup failures committing at once still pause the repository", async () => {
  const server = await pgliteServer();
  const other = await openStoreWithAgents({ url: server.url, pgliteDir: "" });
  closers.push(server.close, other.close);
  const db = server.store;
  await bind(
    db,
    ["a1", "a2", "a3"].map((id) => [id, "widgets"]),
  );
  await fail(db, ["a1"], { message: () => ACP });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = db.transaction(function* (q) {
    yield* startupFailedSteps(q, { itemId: "a2", message: ACP, at: NOW + MIN });
    entered.resolve();
    yield* q.exec(release.promise);
  });
  await entered.promise;
  let settled = false;
  const second = other.store
    .transaction((q) => startupFailedSteps(q, { itemId: "a3", message: ACP, at: NOW + 2 * MIN }))
    .finally(() => (settled = true));
  if (process.env.PAWS_TEST_DATABASE_URL)
    await waitFor(
      async () =>
        settled ||
        (await sqlRows(db, "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'"))
          .length > 0,
    );
  release.resolve();
  await Promise.all([first, second]);
  expect(await pauses(db)).toHaveLength(1);
});

test("a pause with nothing queued still alerts, and a main commit or a restart lifts it", async () => {
  const db = await database();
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

test("a push to main or a pull request merged into it is a main commit; other branches aren't", async () => {
  const repository = { full_name: "acme/widgets", default_branch: "main" };
  const body = (value: object) => ({ repository, ...value });
  const main = async (event: string, data: object) =>
    mainCommitRepository(
      await verifiedFixture({ deliveryId: "delivery", event, payload: JSON.stringify(data) }),
    );
  expect(await main("push", body({ ref: "refs/heads/main" }))).toBe("acme/widgets");
  expect(await main("push", body({ ref: "refs/heads/feature" }))).toBeNull();
  const pull = { merged: true, base: { ref: "main" } };
  expect(await main("pull_request", body({ action: "closed", pull_request: pull }))).toBe(
    "acme/widgets",
  );
  expect(
    await main(
      "pull_request",
      body({ action: "closed", pull_request: { ...pull, merged: false } }),
    ),
  ).toBeNull();
});

test("only a new main delivery can lift the matching repository's pause", async () => {
  const db = await database();
  await fail(db, ["a1", "a2", "a3"]);
  const push = (deliveryId: string, full_name: string, branch: string) =>
    deliverGitHub(
      db,
      {
        deliveryId,
        event: "push",
        payload: JSON.stringify({
          repository: { full_name, default_branch: "main" },
          ref: "refs/heads/" + branch,
          after: "new",
        }),
      },
      DUE,
    );
  await push("other", "acme/other", "main");
  await push("branch", REPO, "feature");
  expect(await pauses(db)).toHaveLength(1);
  expect(await push("first", REPO, "main")).toBe(true);
  expect(await pauses(db)).toHaveLength(0);
  await fail(db, ["a1", "a2", "a3"], { at: DUE + MIN });
  expect(await push("first", REPO, "main")).toBe(false);
  expect(await pauses(db)).toHaveLength(1);
});
