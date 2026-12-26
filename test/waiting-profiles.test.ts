import { writeAgentSettings } from "./fixture-agent-defaults";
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
  insertQueuedItem,
  listOutbox,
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
import { readConfigText } from "./saved-settings";
import { createFakeTracker } from "../src/linear";
import { Orchestrator, questionEffects } from "../src/loop";
import { findOpenQuestion, answerSteps } from "../src/questions";
import { seed as seedRows, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { createFakeAgentProvider, createPluginRegistry, resolvePluginInputs } from "../src/plugins";
import type { PluginHost } from "../src/loop/plugin-inputs";

const basis = expect.any(String);
const profilesAt = expect.any(Number);
const workspaceSnapshot = {
  basis,
  profilesAt,
  sources: { implementer: "workspace", reviewer: "workspace" },
};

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
  settingsSwitch?: unknown;
  basis?: unknown;
  profilesAt?: unknown;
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

const leaseRun = (db: Db, runId: string, commandId: string, leaseUntil: number, endedAt?: number) =>
  seedRows(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      runId,
      runnerId: "runner",
      workspaceId: "workspace",
      generation: 1,
      runnerFence: 0,
      commandId,
      leaseUntil,
      endedAt,
    }),
  );
async function fixture() {
  const { db, close } = await tempStore(),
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
    tracker,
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
    const { item, run } = await beginImplementRun(db, queued.id, 1000);
    await setItem(db, item.id, { state });
    const file = join(runDir(root, run.id), "agent-profile.json");
    mkdirSync(runDir(root, run.id), { recursive: true });
    const candidate = { session: "prior", model: "old", provider: "anthropic" };
    if (snapshot) writeFileSync(file, JSON.stringify({ profiles: oldProfiles, candidate }));
    return { item, run, file, candidate, stored: () => storedProfile(db, root, run.id) };
  };
  const save = async (applyToWaiting?: boolean) => {
    await writeAgentSettings(root, { defaults: profiles });
    const waitingRuns = applyToWaiting ? await orchestrator.applyAgentSettingsToWaiting() : 0;
    return Response.json({ waitingRuns });
  };
  return { db, root, orchestrator, seed, save, calls, tracker, journal };
}

test("saving without the toggle leaves all snapshots byte-for-byte unchanged", async () => {
  const f = await fixture();
  const waiting = await f.seed("awaiting_input");
  const before = await waiting.stored();
  for (const apply of [undefined, false]) {
    expect((await f.save(apply))!.status).toBe(200);
    expect(await waiting.stored()).toEqual(before);
  }
});

test("only unfinished runs without live work leases change; queued items still resolve at start", async () => {
  const f = await fixture();
  const waiting = [];
  for (const s of ["awaiting_input", "running", "verifying", "paused", "recovering"])
    waiting.push(await f.seed(s));
  const expired = await f.seed("running"),
    ended = await f.seed("running"),
    executing = await f.seed("running");
  await withoutForeignKeys(f.db);
  for (const [entry, lease, end] of [
    [expired, 1000, undefined],
    [ended, 2000, 999],
    [executing, 2000, undefined],
  ] as const)
    await leaseRun(f.db, entry.run.id, entry.run.id, lease, end);
  const untouched = [executing];
  for (const s of ["completed", "merged", "cancelled", "queued"]) untouched.push(await f.seed(s));
  const original = await Promise.all(untouched.map((entry) => entry.stored()));
  const queued = await insertQueuedItem(f.db, { id: "not-started" });
  const noSnapshot = await f.seed("recovering", false);
  const response = await f.save(true);
  expect(await response!.json()).toMatchObject({ waitingRuns: 7 });
  for (const entry of [...waiting, expired, ended])
    expect(await entry.stored()).toMatchObject({
      profiles,
      candidate: entry.candidate,
    });
  for (const [index, entry] of untouched.entries())
    expect(await entry.stored()).toEqual(original[index]!);
  expect(await noSnapshot.stored()).toBeNull();
  expect((await getWorkItem(f.db, queued.id))!.currentRunId).toBeNull();
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    profileSnapshot(id: string): unknown;
  };
  const next = await internals.ensureRun(queued);
  expect(await internals.profileSnapshot(next.id)).toEqual(profiles);
});

test("agent change announces once at session start, including after a new run", async () => {
  const f = await fixture();
  const waiting = await f.seed("awaiting_input");
  await f.save(true);
  const internal = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    remoteAgentForItem(id: string): (input: RunAgentOptions) => Promise<RunAgentResult>;
  };
  await setRun(f.db, waiting.run.id, "ended");
  await setItem(f.db, waiting.item.id, { state: "running" });
  const run = await internal.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  const input: RunAgentOptions = {
    role: "implementer",
    runId: run.id,
    itemId: waiting.item.id,
    pawsRoot: f.root,
    worktreePath: f.root,
    prompt: "Continue",
    profile: oldProfiles.implementer,
  };
  await internal.remoteAgentForItem(waiting.item.id)(input);
  await internal.remoteAgentForItem(waiting.item.id)(input);
  expect(f.calls.map((c) => c.profile)).toEqual([profiles.implementer, profiles.implementer]);
  const lines = (await listOutbox(f.db)).filter((row) =>
    (row.payload as { body?: string }).body?.startsWith("Switched to"),
  );
  expect(lines.map((row) => (row.payload as { body: string }).body)).toEqual([
    "Switched to codex new as set in Settings.",
  ]);
});

test("applying Settings refreshes the reviewer while keeping the repository implementer", async () => {
  const f = await fixture();
  const waiting = await f.seed("awaiting_input");
  const implementer = { agent: "opencode", model: "repo" };
  writeFileSync(
    waiting.file,
    JSON.stringify({
      profiles: { ...oldProfiles, implementer },
      sources: { implementer: "repository", reviewer: "workspace" },
      repositoryConfig: {
        vm: { packages: [] },
        agents: { implementer },
        mainCommit: "a".repeat(40),
      },
    }),
  );
  await f.save(true);
  expect(await waiting.stored()).toMatchObject({
    profiles: { implementer, reviewer: profiles.reviewer },
    sources: { implementer: "repository", reviewer: "workspace" },
  });
  const reviewer = { agent: "opencode", model: "repo" } as const;
  await writeAgentSettings(f.root, { defaults: { implementer: profiles.implementer, reviewer } });
  await f.orchestrator.applyAgentSettingsToWaiting();
  expect(await waiting.stored()).toMatchObject({
    profiles: { implementer: profiles.implementer, reviewer },
    sources: { implementer: "workspace", reviewer: "workspace" },
  });
});

test("a retry resolves profiles from Settings, not the previous run's snapshot", async () => {
  const f = await fixture();
  const failed = await f.seed("running");
  await writeAgentSettings(f.root, { defaults: profiles });
  await setRun(f.db, failed.run.id, "lost");
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    readProfileSnapshot(id: string): Promise<unknown>;
  };
  const next = await internals.ensureRun((await getWorkItem(f.db, failed.item.id))!);
  expect(next.id).not.toBe(failed.run.id);
  expect((await getWorkItem(f.db, failed.item.id))!.currentRunId).toBe(next.id);
  expect(await internals.readProfileSnapshot(next.id)).toEqual({
    profiles,
    ...workspaceSnapshot,
  });
  expect(await f.db.run((q) => getRunProfileSteps(q, failed.run.id))).toEqual({
    profiles: oldProfiles,
    candidate: failed.candidate,
  });
});

test("a pending agent switch announcement carries to a retry's new run", async () => {
  const f = await fixture();
  const waiting = await f.seed("awaiting_input");
  await f.save(true);
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
    readProfileSnapshot(id: string): Promise<{
      profiles?: unknown;
      settingsSwitch?: unknown;
      basis?: unknown;
      profilesAt?: unknown;
    } | null>;
  };
  const pending = (await internals.readProfileSnapshot(waiting.run.id))!.settingsSwitch;
  expect(pending).toMatchObject({ previousAgent: "claude" });
  await setRun(f.db, waiting.run.id, "lost");
  await setItem(f.db, waiting.item.id, { state: "running" });
  const next = await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  expect(await internals.readProfileSnapshot(next.id)).toEqual({
    profiles,
    settingsSwitch: pending,
    ...workspaceSnapshot,
  });
  await writeAgentSettings(f.root, { defaults: oldProfiles });
  await setRun(f.db, next.id, "lost");
  const back = await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  expect(await internals.readProfileSnapshot(back.id)).toEqual({
    profiles: oldProfiles,
    ...workspaceSnapshot,
  });
});

test("model-only changes preserve candidate and do not announce an agent switch", async () => {
  const f = await fixture();
  const waiting = await f.seed("paused");
  await writeAgentSettings(f.root, {
    defaults: { ...oldProfiles, implementer: { agent: "claude", model: "new" } },
  });
  expect(await f.orchestrator.applyAgentSettingsToWaiting()).toBe(1);
  expect(await waiting.stored()).toEqual({
    profiles: { ...oldProfiles, implementer: { agent: "claude", model: "new" } },
    candidate: waiting.candidate,
    basis,
    profilesAt,
  });
});

test("an existing remote invocation resolves updated waiting profiles and role-specific fallback", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, { defaults: oldProfiles });
  const waiting = await f.seed("running");
  const internal = f.orchestrator as unknown as {
    remoteAgentForItem(id: string): (input: RunAgentOptions) => Promise<RunAgentResult>;
  };
  for (const role of ["implementer", "reviewer"] as const)
    await internal.remoteAgentForItem(waiting.item.id)({
      role,
      runId: waiting.run.id,
      itemId: waiting.item.id,
      pawsRoot: f.root,
      worktreePath: f.root,
      prompt: "Continue",
    });
  expect((await f.calls[0]!.resolveProfiles!()).profile).toEqual(oldProfiles.implementer);
  const reviewerFallback = { agent: "codex", model: "fallback-review" } as const;
  await writeAgentSettings(f.root, {
    defaults: { ...profiles, reviewerFallback },
  });
  expect(await f.orchestrator.applyAgentSettingsToWaiting()).toBe(1);
  expect(await f.calls[0]!.resolveProfiles!()).toEqual({
    profile: profiles.implementer,
    fallbackProfile: undefined,
  });
  expect(await f.calls[1]!.resolveProfiles!()).toEqual({
    profile: profiles.reviewer,
    fallbackProfile: reviewerFallback,
  });
});

test.each([false, true])(
  "config edits reconcile a waiting run before it starts, prior observation=%s",
  async (observed) => {
    const f = await fixture();
    await writeAgentSettings(f.root, { defaults: oldProfiles });
    const waiting = await f.seed("paused");
    const internals = f.orchestrator as unknown as {
      ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
      remoteAgentForItem(id: string): (input: RunAgentOptions) => Promise<RunAgentResult>;
    };
    if (observed) await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
    await writeAgentSettings(f.root, { defaults: profiles });
    await setItem(f.db, waiting.item.id, { state: "running" });
    expect((await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!)).id).toBe(
      waiting.run.id,
    );
    await internals.remoteAgentForItem(waiting.item.id)({
      role: "implementer",
      runId: waiting.run.id,
      itemId: waiting.item.id,
      pawsRoot: f.root,
      worktreePath: f.root,
      prompt: "Continue",
      profile: oldProfiles.implementer,
    });
    expect(f.calls.map((call) => call.profile)).toEqual([profiles.implementer]);
    expect(await waiting.stored()).toMatchObject({
      profiles,
      candidate: waiting.candidate,
    });
  },
);

test("automatic reconciliation waits for a live runner lease to end", async () => {
  const f = await fixture();
  const waiting = await f.seed("running");
  await writeAgentSettings(f.root, { defaults: profiles });
  await withoutForeignKeys(f.db);
  await leaseRun(f.db, waiting.run.id, "command", 2000);
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
  };
  await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  expect((await waiting.stored())!.profiles).toEqual(oldProfiles);
  await seedRows(f.db, (q) =>
    q.orm
      .update(q.t.runnerWork)
      .set({ endedAt: 1000 })
      .where(eq(q.t.runnerWork.runId, waiting.run.id)),
  );
  await internals.ensureRun((await getWorkItem(f.db, waiting.item.id))!);
  expect((await waiting.stored())!.profiles).toEqual(profiles);
});

test("a retired account order in saved settings changes no waiting run and reaches no runner", async () => {
  const f = await fixture();
  const config = f.root;
  await writeAgentSettings(config, { defaults: oldProfiles });
  const waiting = await f.seed("paused");
  const before = await waiting.stored();
  const retired = useMemorySettings(
    config,
    `${readConfigText(config)}\n[agents.defaults.accounts]\nimplementer = ["01J0000000000000000000000A"]\nreviewer = ["01J0000000000000000000000X"]\n`,
    { profiles: oldProfiles, ciFixAttempts: 3 },
  );
  cleanups.push(async () => retired.release());
  expect(await f.orchestrator.applyAgentSettingsToWaiting()).toBe(0);
  expect(await waiting.stored()).toEqual(before);
  const internal = f.orchestrator as unknown as {
    remoteAgentForItem(id: string): (input: RunAgentOptions) => Promise<RunAgentResult>;
  };
  await internal.remoteAgentForItem(waiting.item.id)({
    role: "reviewer",
    runId: waiting.run.id,
    itemId: waiting.item.id,
    pawsRoot: f.root,
    worktreePath: f.root,
    prompt: "Review",
  });
  expect(f.calls[0]).not.toHaveProperty("accounts");
});

test("a new run saves the Settings profiles and asks nothing, even with presets saved", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, {
    defaults: oldProfiles,
    presets: {
      Opus: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "codex", model: "review" },
      },
    },
  });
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
  await f.db.run((q) =>
    saveRunProfileSteps(
      q,
      waiting.run.id,
      { profiles: stale, basis: "settings before the deploy", profilesAt: 1000 },
      1000,
    ),
  );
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

test("a reviewer left on the agent's default model is stored with the runner's default", async () => {
  const f = await fixture();
  const waiting = await f.seed("verifying");
  await writeAgentSettings(f.root, { defaults: stale });
  await f.orchestrator.applyAgentSettingsToWaiting();
  expect((await waiting.stored())!.profiles.reviewer).toEqual({ agent: "codex", model: null });
  codexCatalog(f);
  await seedRows(f.db, (q) =>
    q.orm.update(q.t.runProfile).set({ snapshot: { profiles: oldProfiles, basis: "older" } }),
  );
  await f.orchestrator.applyAgentSettingsToWaiting();
  expect((await waiting.stored())!.profiles).toEqual({
    implementer: { agent: "claude", model: null as unknown as string },
    reviewer: { agent: "codex", model: "gpt-6.2-sol" },
  });
});

test("a fixed Grok turn asks before launch and carries the replacement into a fresh run", async () => {
  const f = await fixture();
  const { item, run, file } = await f.seed("running");
  await setItem(f.db, item.id, { sessionKey: "retired-session" });
  writeFileSync(
    file,
    JSON.stringify({
      profiles: { ...oldProfiles, implementer: { agent: "grok", model: null } },
      sources: { implementer: "override", reviewer: "workspace" },
    }),
  );
  const gate = f.orchestrator as unknown as {
    checkRunProfiles(item: WorkItemRecord, runId: string): Promise<boolean>;
  };
  expect(await gate.checkRunProfiles((await getWorkItem(f.db, item.id))!, run.id)).toBe(false);
  const question = await findOpenQuestion(f.db, "retired-session");
  expect(question?.options).toEqual(["claude", "codex", "opencode", "Stop"]);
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
  await withoutForeignKeys(f.db);
  await seedRows(f.db, (q) =>
    q.orm.insert(q.t.workStart).values({
      itemId: item.id,
      workspaceId: "workspace",
      idempotencyKey: item.id,
      mode: "code",
      proposedBy: "owner",
      proposedAt: 1000,
      startedBy: "owner",
      startedAt: 1000,
    }),
  );
  const { definition } = createFakeAgentProvider();
  const load = (implementationVersion: string) => ({
    definition: {
      ...definition,
      implementationVersion,
      configSchema: { type: "object", properties: {} },
      configuration: { schemaVersion: 1, repoOverrideKeys: [] },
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
