import { TEST_AGENTS } from "./agent-facts";
import { fixtureRepositoryConfig, useFixtureAgents } from "./fixture-agents";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  pendingRestartHandoff,
  postgresDb,
  insertQueuedItem,
  getRunProfileSteps,
  getWorkItem,
  saveRunProfileSteps,
  syncSteps,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { eq } from "drizzle-orm";
import { runDir, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { useMemorySettings } from "../src/config";
import { createFakeTracker } from "../packages/plugin-linear/src/linear";
import { Orchestrator, questionEffects } from "../src/loop";
import { findOpenQuestion, answerSteps } from "../src/questions";
import { bindFixtureRepository, seed as seedRows, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { workspaceSettings } from "./plugin-values";
import { createFakeAgentProvider, createPluginRegistry, resolvePluginInputs } from "../src/plugins";
import type { PluginHost } from "../src/loop/plugin-inputs";

const oldProfiles = {
  implementer: { agent: "claude", model: "old" },
  reviewer: { agent: "codex", model: "review" },
} as const;
const profiles = {
  implementer: { agent: "codex", model: "new" },
  reviewer: { agent: "claude", model: "review" },
} as const;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type ItemValues = { state?: string; sessionKey?: string | null };

const setItem = (db: Db, id: string, values: ItemValues) =>
  seedRows(db, (q) => q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id)));

type StoredProfile = {
  profiles: {
    implementer: { agent: string; model?: string };
    [role: string]: unknown;
  };
  candidate?: unknown;
};

const storedProfile = async (db: Db, root: string, runId: string) => {
  const row = await db.run((q) => getRunProfileSteps(q, runId));
  if (row) return row as StoredProfile;
  const file = join(runDir(root, runId), "agent-profile.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StoredProfile) : null;
};

const setRun = (db: Db, id: string, status: string) =>
  seedRows(db, (q) => q.orm.update(q.t.run).set({ status }).where(eq(q.t.run.id, id)));

async function fixture(agents?: readonly string[]) {
  const { db: opened, close } = await tempStore();
  const installed = agents?.map((id) => ({ id, label: id, version: "1.0.0" }));
  const db = installed
      ? postgresDb(opened.orm, TEST_AGENTS, undefined, undefined, () => installed)
      : opened,
    root = tempHome(),
    clock = new FakeClock(1000),
    settings = useMemorySettings(root);
  cleanups.push(async () => {
    settings.release();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const calls: RunAgentOptions[] = [];
  const runner = async (input: RunAgentOptions): Promise<RunAgentResult> => {
    calls.push(input);
    await input.onEvent?.({
      type: "session_started",
      role: input.role,
      sessionId: "fresh",
      cwd: root,
      identity: { session: "fresh", model: input.profile!.model!, provider: "openai" },
    });
    return {
      role: input.role,
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
    };
  };
  const tracker = createFakeTracker();
  const journal: string[] = [];
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    journal: (line) => journal.push(line),
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runner },
  });
  let n = 0;
  const seed = async (state: string, snapshot = true) => {
    const queued = await insertQueuedItem(db, { id: `item-${++n}`, now: 1000 });
    await bindFixtureRepository(db, queued.id);
    const { item, run } = await beginImplementRun(db, queued.id, 1000);
    await setItem(db, item.id, { state });
    const file = join(runDir(root, run.id), "agent-profile.json");
    mkdirSync(runDir(root, run.id), { recursive: true });
    const candidate = { session: "prior", model: "old", provider: "anthropic" };
    if (snapshot) writeFileSync(file, JSON.stringify({ profiles: oldProfiles, candidate }));
    return { item, run, file, candidate, stored: () => storedProfile(db, root, run.id) };
  };
  return { db, root, orchestrator, seed, calls, tracker, journal };
}

test("a retry takes the agents that the repository's paws.yaml names now", async () => {
  const f = await fixture();
  const failed = await f.seed("running");
  useFixtureAgents(f.root, profiles);
  await setRun(f.db, failed.run.id, "lost");
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    readProfileSnapshot(id: string): Promise<unknown>;
  };
  const next = await internals.ensureRun((await getWorkItem(f.db, failed.item.id))!);
  expect(next.id).not.toBe(failed.run.id);
  expect((await getWorkItem(f.db, failed.item.id))!.currentRunId).toBe(next.id);
  expect(await internals.readProfileSnapshot(next.id)).toMatchObject({
    profiles,
    sources: { implementer: "repository", reviewer: "repository" },
  });
  expect(await f.db.run((q) => getRunProfileSteps(q, failed.run.id))).toEqual({
    profiles: oldProfiles,
    candidate: failed.candidate,
  });
});

test("a new run saves the named agents and asks nothing", async () => {
  const f = await fixture();
  useFixtureAgents(f.root, oldProfiles);
  const failed = await f.seed("running");
  await setItem(f.db, failed.item.id, { sessionKey: "acme-session" });
  await setRun(f.db, failed.run.id, "lost");
  const item = async () => (await getWorkItem(f.db, failed.item.id))!;
  const gate = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
  };
  const run = await gate.ensureRun(await item());
  expect(await gate.checkRunProfiles(await item(), run.id)).toBe(true);
  expect((await storedProfile(f.db, f.root, run.id))!.profiles).toEqual(oldProfiles);
  expect(await findOpenQuestion(f.db, "acme-session")).toBeNull();
});

const codexCatalog = (f: { orchestrator: Orchestrator }) => {
  const internals = f.orchestrator as unknown as { options: { modelCatalogs?: unknown } };
  internals.options.modelCatalogs = () =>
    syncSteps(() => [
      {
        agent: "codex",
        models: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.2-sol" }],
        defaultModel: "gpt-6.2-sol",
      },
    ]);
};

const stale = {
  implementer: { agent: "claude", model: null },
  reviewer: { agent: "codex", model: null },
} as const;

test("a run stored with no reviewer model gets the runner's default when its profiles are read", async () => {
  const f = await fixture();
  codexCatalog(f);
  const waiting = await f.seed("verifying");
  await f.db.run((q) => saveRunProfileSteps(q, waiting.run.id, { profiles: stale }, 1000));
  const internals = f.orchestrator as unknown as {
    profileSnapshot(runId: string): Promise<unknown>;
  };
  expect(await internals.profileSnapshot(waiting.run.id)).toEqual({
    ...stale,
    reviewer: { agent: "codex", model: "gpt-6.2-sol" },
  });
  expect((await waiting.stored())!.profiles.reviewer).toEqual({
    agent: "codex",
    model: "gpt-6.2-sol",
  });
});

async function startInWorkspace(db: Db, itemId: string) {
  await withoutForeignKeys(db);
  await seedRows(db, (q) =>
    q.orm.insert(q.t.workStart).values({
      itemId,
      workspaceId: "workspace",
      idempotencyKey: itemId,
      mode: "code",
      proposedBy: "owner",
      proposedAt: 1000,
      startedBy: "owner",
      startedAt: 1000,
    }),
  );
}

test("a run whose agent is no longer installed asks before launch and carries the replacement into a fresh run", async () => {
  const f = await fixture(["claude", "codex", "sample-agent"]);
  const { item, run } = await f.seed("running");
  await setItem(f.db, item.id, { sessionKey: "retired-session" });
  await startInWorkspace(f.db, item.id);
  await f.db.run((q) =>
    saveRunProfileSteps(
      q,
      run.id,
      {
        profiles: { ...oldProfiles, implementer: { agent: "grok", model: null } },
        sources: { implementer: "override", reviewer: "workspace" },
      },
      1000,
    ),
  );
  const gate = f.orchestrator as unknown as {
    checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
  };
  expect(await gate.checkRunProfiles((await getWorkItem(f.db, item.id))!, run.id)).toBe(false);
  const question = await findOpenQuestion(f.db, "retired-session");
  expect(question?.body).toBe(
    "grok is no longer installed. Which agent should continue in a fresh session?",
  );
  expect(question?.options).toEqual(["claude", "codex", "sample-agent", "Retry", "Stop"]);
  expect(f.calls).toHaveLength(0);
  await f.db.transaction((q) =>
    answerSteps(
      q,
      {
        sessionId: "retired-session",
        deliveryId: "reply",
        answeredBy: "owner",
        body: "claude",
        now: 1100,
      },
      questionEffects(f.db, { now: 1100 }),
    ),
  );
  expect(await pendingRestartHandoff(f.db, item.id)).toMatchObject({ recoveryAgent: "claude" });
});

test("a waiting run goes on with the new version of its updated agent", async () => {
  const f = await fixture();
  const { item, run, stored } = await f.seed("running");
  await startInWorkspace(f.db, item.id);
  const { definition } = createFakeAgentProvider();
  const load = (implementationVersion: string) => ({
    definition: {
      ...definition,
      implementationVersion,
      settings: workspaceSettings(),
    },
  });
  const internal = f.orchestrator as unknown as {
    options: { pluginHost?: PluginHost; remoteExecution?: object };
    remoteAgentForItem(itemId: string): (options: object) => Promise<void>;
    checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
    savePluginInputs(runId: string, saved: object, pluginInputs: []): Promise<void>;
    heldByPublication(item: WorkItemRecord): Promise<boolean>;
  };
  const check = async () => internal.checkRunProfiles((await getWorkItem(f.db, item.id))!, run.id);
  await f.db.run((q) =>
    saveRunProfileSteps(
      q,
      run.id,
      {
        profiles: { ...profiles, implementer: { agent: definition.name, model: "sample" } },
        pluginInputs: resolvePluginInputs(createPluginRegistry([load("1.0.0")]), {}),
      },
      1000,
    ),
  );
  internal.options.pluginHost = { installations: [load("1.0.0")] };
  expect(await check()).toBe(true);
  const before = await stored();
  internal.options.pluginHost = { installations: [load("2.0.0")] };
  // Why: A turn that a runner still works on after a restart ends on the version it started with.
  await seedRows(f.db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      runId: run.id,
      runnerId: "box",
      workspaceId: "workspace",
      commandId: "turn",
      generation: 1,
      runnerFence: 0,
      leaseUntil: 1_000_000_000_000_000,
    }),
  );
  expect(await check()).toBe(true);
  expect(await stored()).toEqual(before);
  await seedRows(f.db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: 2000 }));
  // Why: So does a finished turn whose commit Paws is still publishing.
  const { heldByPublication } = internal;
  internal.heldByPublication = async () => true;
  expect(await check()).toBe(true);
  expect(await stored()).toEqual(before);
  internal.heldByPublication = heldByPublication;
  // Why: The agent can be switched while the new settings are read. The switch wins.
  const switched = { ...before!, profiles };
  await internal.savePluginInputs(run.id, switched, []);
  expect(await stored()).toEqual(before);
  const saved = async (implementationVersion: string) =>
    expect(await stored()).toMatchObject({
      profiles: before!.profiles,
      pluginInputs: [{ implementationVersion }],
    });
  // Why: That turn can still fail and start again without a new check of the run.
  internal.options.remoteExecution = {
    agentForItem: () => (options: RunAgentOptions) => options.beforeRecovery?.(),
  };
  await internal.remoteAgentForItem(item.id)({ role: "implementer" });
  await saved("2.0.0");
  internal.options.pluginHost = { installations: [load("3.0.0")] };
  expect(await check()).toBe(true);
  await saved("3.0.0");
  internal.options.pluginHost = { installations: [] };
  expect(await check()).toBe(false);
  expect((await getWorkItem(f.db, item.id))?.state).toBe("failed");
});

test("an edited paws.yaml leaves a run that is under way with its agents", async () => {
  const f = await fixture();
  useFixtureAgents(f.root, oldProfiles);
  const waiting = await f.seed("paused");
  const before = await waiting.stored();
  useFixtureAgents(f.root, profiles);
  await setItem(f.db, waiting.item.id, { state: "running" });
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
  };
  const run = await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  expect(run.id).toBe(waiting.run.id);
  expect(await waiting.stored()).toEqual(before);
});
