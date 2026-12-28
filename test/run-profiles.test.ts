import { TEST_AGENTS } from "./agent-facts";
import { fixtureRepositoryConfig, useFixtureAgents } from "./fixture-agents";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  postgresDb,
  insertRunSteps,
  setCurrentRunSteps,
  getRunProfileSteps,
  getWorkItem,
  insertQueuedItem,
  insertRunProfileIfMissingSteps,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { runDir } from "../src/acp";
import { useMemorySettings } from "../src/config";
import { Orchestrator, backfillRunProfiles } from "../src/loop";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";
import { bindFixtureRepository, seed } from "./pglite-fixtures";
import { eq } from "drizzle-orm";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const first = {
  implementer: { agent: "claude", model: "first" },
  reviewer: { agent: "codex", model: "review" },
} as const;
const changed = {
  implementer: { agent: "codex", model: "changed" },
  reviewer: { agent: "claude", model: "other" },
} as const;
const candidate = { session: "s-1", model: "first", provider: "anthropic" };

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  return db;
}

function home(config?: string): string {
  const root = tempHome();
  const settings = useMemorySettings(root, config);
  cleanups.push(() => {
    settings.release();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function runFor(db: Db, id: string) {
  const queued = await insertQueuedItem(db, { id, now: 1000 });
  return (await beginImplementRun(db, queued.id, 1000)).run;
}

function legacyFile(root: string, runId: string, record: unknown): string {
  mkdirSync(runDir(root, runId), { recursive: true });
  const file = join(runDir(root, runId), "agent-profile.json");
  writeFileSync(file, JSON.stringify(record));
  return file;
}

const profileOf = (db: Db, runId: string) => db.run((q) => getRunProfileSteps(q, runId));

type Internals = {
  leasedJobs: Map<string, { payload: unknown }>;
  ensureRun(item: WorkItemRecord, fresh?: boolean): Promise<{ id: string }>;
  saveCandidate(runId: string, candidate: unknown): Promise<void>;
  profileSnapshot(runId: string): Promise<unknown>;
  candidateFor(runId: string): Promise<unknown>;
  checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
};

function worker(
  db: Db,
  root: string,
  now = 1000,
  options: Partial<ConstructorParameters<typeof Orchestrator>[0]> = {},
): Internals {
  const clock = new FakeClock(now);
  return new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    ...options,
  }) as unknown as Internals;
}

test("a second worker whose paws.yaml names other agents goes on with the saved ones", async () => {
  const db = await store();
  const [one, two] = [home(), home()];
  useFixtureAgents(one, first);
  useFixtureAgents(two, changed);
  const queued = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  await bindFixtureRepository(db, queued.id);
  const a = worker(db, one);
  const run = await a.ensureRun((await getWorkItem(db, queued.id))!);
  await a.saveCandidate(run.id, candidate);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, queued.id)),
  );
  const b = worker(db, two);
  expect((await b.ensureRun((await getWorkItem(db, queued.id))!)).id).toBe(run.id);
  expect(await b.profileSnapshot(run.id)).toEqual(first);
  expect(await b.candidateFor(run.id)).toEqual(candidate);
  expect(existsSync(join(runDir(two, run.id), "agent-profile.json"))).toBe(false);
});

test("a legacy snapshot is stored as written and kept on resume", async () => {
  const db = await store();
  const root = home();
  useFixtureAgents(root, first);
  const run = await runFor(db, "item-1");
  const saved = { profiles: changed, candidate };
  legacyFile(root, run.id, saved);
  expect(await backfillRunProfiles(db, root)).toBe(1);
  expect(await profileOf(db, run.id)).toEqual(saved);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, run.itemId)),
  );
  const resumed = worker(db, root);
  expect((await resumed.ensureRun((await getWorkItem(db, run.itemId))!)).id).toBe(run.id);
  expect(await resumed.profileSnapshot(run.id)).toEqual(changed);
  expect(await profileOf(db, run.id)).toEqual(saved);
  expect(await backfillRunProfiles(db, root)).toBe(0);
});

test("an interrupted backfill completes on retry and keeps rows already stored", async () => {
  const db = await store();
  const root = home();
  const runs = [await runFor(db, "item-1"), await runFor(db, "item-2")];
  const files = runs.map((run) => legacyFile(root, run.id, { profiles: first, candidate }));
  let calls = 0;
  const crashing = Object.create(db, {
    run: {
      value: (...args: Parameters<Db["run"]>) => {
        if (++calls > 2) throw new Error("killed");
        return db.run(...args);
      },
    },
  }) as Db;
  await expect(backfillRunProfiles(crashing, root)).rejects.toThrow("killed");
  const stored = await Promise.all(runs.map((run) => profileOf(db, run.id)));
  const moved = stored.findIndex((row) => row !== null);
  expect(moved).toBeGreaterThanOrEqual(0);
  expect(stored[1 - moved]).toBeNull();
  writeFileSync(files[moved]!, JSON.stringify({ profiles: changed }));
  expect(await backfillRunProfiles(db, root)).toBe(1);
  for (const run of runs)
    expect(await profileOf(db, run.id)).toEqual({ profiles: first, candidate });
});

test("concurrent writers keep one profile row per run", async () => {
  const db = await store();
  const run = await runFor(db, "item-1");
  await Promise.all(
    [first, changed, first].map((profiles, index) =>
      db.transaction((q) => insertRunProfileIfMissingSteps(q, run.id, { profiles }, index)),
    ),
  );
  const rows = await db.run((q) =>
    q.all(q.orm.select().from(q.t.runProfile).where(eq(q.t.runProfile.runId, run.id))),
  );
  expect(rows).toHaveLength(1);
  expect([first, changed] as unknown[]).toContainEqual(
    (rows[0]!.snapshot as { profiles: unknown }).profiles,
  );
});

test("a run without saved profiles takes them from paws.yaml only for its own agent", async () => {
  const db = await store();
  const root = home();
  useFixtureAgents(root, { ...first, implementer: { agent: "opencode", model: null } });
  const { queue } = await workspaceWithRunners(db);
  const selected = postgresDb(db.orm, TEST_AGENTS, undefined, undefined, () => [
    { id: "opencode", label: "OpenCode", version: "1.0.0" },
    { id: "codex", label: "Codex", version: "1.0.0" },
  ]);
  const current = worker(selected, root);
  for (const agent of ["opencode", "sample"]) {
    await queue(agent);
    const run = await db.transaction(function* (q) {
      const row = yield* insertRunSteps(q, { itemId: agent, agent, now: NOW });
      yield* setCurrentRunSteps(q, agent, row.id);
      return row;
    });
    if (agent === "opencode") {
      expect(await current.profileSnapshot(run.id)).toMatchObject({
        implementer: { agent, model: null },
        reviewer: first.reviewer,
      });
    } else {
      await expect(current.profileSnapshot(run.id)).rejects.toThrow(
        "profile is missing for sample",
      );
      expect(await profileOf(db, run.id)).toBeNull();
    }
  }
});
