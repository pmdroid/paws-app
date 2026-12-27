import { writeAgentSettings } from "./fixture-agent-defaults";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  bindWorkItemRepository,
  postgresDb,
  finishRunnerWorkSteps,
  insertRunnerResultSteps,
  insertRunSteps,
  markRunSteps,
  saveRunProfileSteps,
  type ApprovedAgentPackage,
  setCurrentRunSteps,
  getRunProfileSteps,
  readSettingSteps,
  getWorkItem,
  insertQueuedItem,
  insertRunProfileIfMissingSteps,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { runDir } from "../src/acp";
import { useMemorySettings } from "../src/config";
import { Orchestrator, backfillRunProfiles } from "../src/loop";
import { createFakeGitReader } from "../src/closeout-spec";
import { readMirrorRepositoryConfig } from "../src/repository-config";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import { runnerWorkFixture } from "./runner-work-fixture";
import { stage } from "./stage-fixture";
import { repositoryBinding } from "./repository-binding";
import { packaged } from "./agent-package";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";
import { seed } from "./pglite-fixtures";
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
  reconcileWaitingProfiles(): Promise<number>;
  applyAgentSettingsToWaiting(): Promise<number>;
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
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    ...options,
  }) as unknown as Internals;
}

test("a run keeps its old check until its work is saved, then a new one pins the new version", async () => {
  const f = await runnerWorkFixture();
  cleanups.push(() => f.close());
  const root = home("[experimental]\nplugin_system = true\n");
  await writeAgentSettings(root, { defaults: first });
  const plugin = stage([], async () => ({ kind: "pass", evidence: [] }));
  const definition = { ...plugin.definition, implementationVersion: "2" };
  let down = true;
  const resume = () =>
    worker(f.db, root, f.clock.at, {
      verifyStages: [{ plugin: { ...plugin, definition } }],
      async readRepositoryConfig(path) {
        if (down) return { vm: { packages: [] }, kind: "unavailable", error: "GitHub is down" };
        const yaml = "version: 1\npipeline:\n  - use: verify-widgets\n";
        return readMirrorRepositoryConfig(path, createFakeGitReader({ ".agents/paws.yaml": yaml }));
      },
    });
  const pipeline = [{ stageId: "verify-widgets", implementationVersion: "1", config: {} }];
  await f.db.run((q) =>
    saveRunProfileSteps(q, f.run.id, { profiles: first, pipeline }, f.clock.at),
  );
  const item = async () => (await getWorkItem(f.db, f.item.id))!;
  const keepsRun = async () => {
    const paws = resume();
    expect((await paws.ensureRun(await item())).id).toBe(f.run.id);
    expect(await paws.checkRunProfiles(await item(), f.run.id)).toBe(true);
  };

  const { command, result } = await f.admit(1);
  await keepsRun();

  await seed(f.db, (q) =>
    q.orm.insert(q.t.runBundle).values({
      ...{ id: "bundle", workspaceId: f.workspaceId, repository: "fixture/repository" },
      ...{ runId: f.run.id, itemId: f.item.id, commandId: command.id, generation: 1 },
      ...{ kind: "candidate", sequence: 0, status: "ready", reservedAt: f.clock.at },
      ...{ createdAt: f.clock.at, readyAt: f.clock.at, outcome: { stopReason: "end_turn" } },
    }),
  );
  f.clock.at = command.expiresAt + RUNNER_LEASE_GRACE_MS + 1;
  await keepsRun();

  // Why: Recorded and ended, but still marked as lost, as when Paws publishes for a runner that went away.
  const row = { runId: f.run.id, generation: 1, commandId: command.id, receivedAt: f.clock.at };
  await f.db.transaction((q) =>
    insertRunnerResultSteps(q, { ...row, payload: JSON.stringify(result) }),
  );
  await f.db.transaction((q) => finishRunnerWorkSteps(q, f.run.id, 1, f.clock.at));
  await seed(f.db, (q) =>
    q.orm
      .update(q.t.runnerWork)
      .set({ lostAt: f.clock.at })
      .where(eq(q.t.runnerWork.runId, f.run.id)),
  );
  // Why: Without main's settings a new run would lose the check, and the work could merge unchecked.
  await expect(resume().ensureRun(await item())).rejects.toThrow("GitHub is down");
  expect((await item()).currentRunId).toBe(f.run.id);
  down = false;
  const next = await resume().ensureRun(await item());
  expect(next.id).not.toBe(f.run.id);
  expect(await profileOf(f.db, next.id)).toMatchObject({
    pipeline: [{ stageId: "verify-widgets", implementationVersion: "2" }],
  });
}, 30_000);

test("a run from before its repository was known gives way to one with the repository's checks", async () => {
  const db = await store();
  const root = home("[experimental]\nplugin_system = true\n");
  await writeAgentSettings(root, { defaults: first });
  let yaml = "version: 1\npipeline:\n  - use: verify-widgets\n";
  const resume = () =>
    worker(db, root, 1000, {
      verifyStages: [{ plugin: stage([], async () => ({ kind: "pass", evidence: [] })) }],
      readRepositoryConfig: (path) =>
        readMirrorRepositoryConfig(path, createFakeGitReader({ ".agents/paws.yaml": yaml })),
    });
  await insertQueuedItem(db, { id: "late", now: 1000 });
  const run = async () => resume().ensureRun((await getWorkItem(db, "late"))!);

  const early = await run();
  expect(await run()).toMatchObject({ id: early.id });
  expect(await profileOf(db, early.id)).not.toHaveProperty("pipeline");

  await bindWorkItemRepository(
    db,
    "late",
    repositoryBinding({ id: "fixture/repository", baseSha: "a".repeat(40) }),
  );
  const checks = yaml;
  yaml = "version: 1\n";
  expect(await run()).toMatchObject({ id: early.id });
  // Why: A broken file can still name a check, so the work waits for a readable one.
  yaml = checks + "bogus: 1\n";
  await expect(run()).rejects.toThrow("bogus");
  yaml = checks;
  const next = await run();
  expect(next.id).not.toBe(early.id);
  expect(await profileOf(db, next.id)).toMatchObject({
    pipeline: [{ stageId: "verify-widgets", implementationVersion: "1" }],
  });
  expect(await run()).toMatchObject({ id: next.id });
});

test("a retry of a run without its checks reads them again", async () => {
  const f = await runnerWorkFixture();
  cleanups.push(() => f.close());
  const root = home("[experimental]\nplugin_system = true\n");
  await writeAgentSettings(root, { defaults: first });
  const yaml = "version: 1\npipeline:\n  - use: verify-widgets\n";
  const paws = worker(f.db, root, f.clock.at, {
    verifyStages: [{ plugin: stage([], async () => ({ kind: "pass", evidence: [] })) }],
    readRepositoryConfig: (path) =>
      readMirrorRepositoryConfig(path, createFakeGitReader({ ".agents/paws.yaml": yaml })),
  });
  await f.db.run((q) => saveRunProfileSteps(q, f.run.id, { profiles: first }, f.clock.at));
  await f.admit(1);
  await f.db.run((q) => markRunSteps(q, f.run.id, "lost", f.clock.at));
  const payload = { reason: "transient_failure", runId: f.run.id };
  paws.leasedJobs.set(f.item.id, { payload });
  const next = await paws.ensureRun((await getWorkItem(f.db, f.item.id))!);
  expect(next.id).not.toBe(f.run.id);
  expect(await profileOf(f.db, next.id)).toMatchObject({
    pipeline: [{ stageId: "verify-widgets" }],
  });
}, 30_000);

test("a second worker with a fresh home recovers the saved identity after the defaults changed", async () => {
  const db = await store();
  const [one, two] = [home(), home()];
  await writeAgentSettings(one, { defaults: first });
  await writeAgentSettings(two, { defaults: changed });
  const queued = await insertQueuedItem(db, { id: "item-1", now: 1000 });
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
  const edited = { ...first, implementer: { agent: "claude", model: "edited" } } as const;
  await writeAgentSettings(two, { defaults: edited });
  await b.ensureRun((await getWorkItem(db, queued.id))!);
  expect(await b.profileSnapshot(run.id)).toEqual(edited);
  expect(await b.candidateFor(run.id)).toEqual(candidate);
});

test("after a local settings change, later reconciliations keep runs another worker chose", async () => {
  const db = await store();
  const [one, two] = [home(), home()];
  await writeAgentSettings(one, { defaults: first });
  await writeAgentSettings(two, { defaults: changed });
  const a = worker(db, one);
  const edited = { ...first, implementer: { agent: "claude", model: "edited" } } as const;
  await writeAgentSettings(one, { defaults: edited });
  await a.reconcileWaitingProfiles();
  const queued = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  const run = await worker(db, two, 2000).ensureRun((await getWorkItem(db, queued.id))!);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, queued.id)),
  );
  expect(await a.reconcileWaitingProfiles()).toBe(0);
  expect(await a.profileSnapshot(run.id)).toEqual(changed);
});

test("an earlier local settings change never replaces profiles another worker decided later", async () => {
  const db = await store();
  const [one, two] = [home(), home()];
  await writeAgentSettings(one, { defaults: first });
  await writeAgentSettings(two, { defaults: changed });
  const a = worker(db, one);
  const chosen = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  const run = await a.ensureRun((await getWorkItem(db, chosen.id))!);
  const legacy = await runFor(db, "item-2");
  await db.run((q) => insertRunProfileIfMissingSteps(q, legacy.id, { profiles: first }, 1000));
  for (const id of [chosen.id, legacy.itemId])
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, id)),
    );
  const edited = { ...first, implementer: { agent: "claude", model: "edited" } } as const;
  await writeAgentSettings(one, { defaults: edited });
  expect(await a.reconcileWaitingProfiles()).toBe(2);
  expect(await worker(db, two, 2000).applyAgentSettingsToWaiting()).toBe(2);
  expect(await a.reconcileWaitingProfiles()).toBe(0);
  for (const id of [run.id, legacy.id]) expect(await a.profileSnapshot(id)).toEqual(changed);
});

test("a legacy snapshot is stored as written and keeps its settings change on resume", async () => {
  const db = await store();
  const root = home();
  await writeAgentSettings(root, { defaults: first });
  const run = await runFor(db, "item-1");
  const saved = {
    profiles: changed,
    candidate,
    settingsSwitch: { id: "switch", previousAgent: "claude" },
  };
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

test("waiting profile reconciliation updates reviewers without replacing a retry implementer", async () => {
  const db = await store();
  const root = home();
  const run = await runFor(db, "retry");
  const implementer = { agent: "grok", model: null } as const;
  const reviewerFallback = { agent: "codex", model: "fallback" } as const;
  await db.run((q) =>
    insertRunProfileIfMissingSteps(
      q,
      run.id,
      {
        profiles: { ...first, implementer },
        sources: { implementer: "override", reviewer: "workspace" },
      },
      1000,
    ),
  );
  await writeAgentSettings(root, { defaults: { ...changed, reviewerFallback } });
  expect(await worker(db, root).applyAgentSettingsToWaiting()).toBe(1);
  expect(await profileOf(db, run.id)).toMatchObject({
    profiles: { implementer, reviewer: changed.reviewer, reviewerFallback },
    sources: { implementer: "override", reviewer: "workspace" },
  });
});

test("missing run profiles never restore the deployment agent over a workspace choice", async () => {
  const db = await store();
  const root = home();
  await writeAgentSettings(root, { defaults: first });
  const { queue } = await workspaceWithRunners(db);
  const selected = postgresDb(db.orm, undefined, undefined, undefined, () => [
    { id: "opencode", label: "OpenCode", version: "1.0.0" },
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
      expect(await db.run((q) => readSettingSteps(q, "item-implementer:" + agent))).toBeNull();
    }
  }
});

test("a new run saves the copy of each agent, a retry keeps it and a fresh attempt chooses again", async () => {
  const db = await store();
  const root = home();
  await writeAgentSettings(root, { defaults: first });
  const { queue } = await workspaceWithRunners(db);
  await queue("copies");
  let packageTarget: ApprovedAgentPackage | undefined;
  const chosen = postgresDb(db.orm, undefined, undefined, undefined, () => [
    { id: "claude", label: "Claude", version: "1.0.0", packageTarget },
  ]);
  const current = worker(chosen, root);
  const attempt = async (fresh?: boolean) => {
    const run = await current.ensureRun((await getWorkItem(db, "copies"))!, fresh);
    await db.run((q) => markRunSteps(q, run.id, "lost", NOW));
    const payload = { reason: "transient_failure", runId: run.id };
    current.leasedJobs.set("copies", { payload });
    return ((await profileOf(db, run.id)) as { agentCopies?: unknown }).agentCopies;
  };
  const builtin = { claude: { kind: "builtin", version: "1.0.0" } };
  expect(await attempt()).toEqual(builtin);
  packageTarget = packaged("claude");
  expect(await attempt()).toEqual(builtin);
  const { package: name, version } = packageTarget.implementation;
  const installed = { claude: { kind: "package", package: name, version } };
  expect(await attempt(true)).toEqual(installed);
  packageTarget = undefined;
  expect(await attempt()).toEqual(installed);
});
