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
import { Orchestrator } from "../src/loop";
import { answerQuestionSteps, findOpenQuestion } from "../src/questions";
import { seed as seedRows, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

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

const answerQuestion = (db: Db, id: string, input: Parameters<typeof answerQuestionSteps>[2]) =>
  db.transaction((q) => answerQuestionSteps(q, id, input));

type StoredProfile = {
  profiles: {
    implementer: { agent: string; model?: string };
    labelProblems?: unknown;
    [role: string]: unknown;
  };
  profileLabels?: unknown;
  settingsSwitch?: unknown;
  basis?: unknown;
  profilesAt?: unknown;
  candidate?: unknown;
};

/** The run's stored profile, or the legacy file a run saved before the database kept it. */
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
  const implementer = { agent: "grok", model: "repo" };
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
  const reviewer = { agent: "grok", model: "repo" } as const;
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
  // Reading the failed run's legacy file stored it, so another instance reads the same profile.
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
  // Settings moved back to the original agent: there is no switch left to announce.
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

test("Acme labels change only the next run and a failed Linear read retains its labels", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, {
    defaults: oldProfiles,
    presets: {
      Opus: {
        implementer: { agent: "claude", model: "opus" },
        reviewer: { agent: "codex", model: "review" },
      },
      Codex: {
        implementer: { agent: "codex", model: "acme-codex" },
        reviewer: { agent: "claude", model: "review" },
      },
    },
  });
  const failed = await f.seed("running");
  const item = async () => (await getWorkItem(f.db, failed.item.id))!;
  const internals = f.orchestrator as unknown as {
    ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
  };
  const labels = async (implementer: string) =>
    f.tracker.repositoryHints.set((await item()).linearIssueId, {
      mentions: [],
      issueLabels: [],
      parentLabels: [],
      projectLabels: [],
      profileLabels: { implementer },
    });
  const snapshot = async (id: string) => (await storedProfile(f.db, f.root, id))!;
  await setRun(f.db, failed.run.id, "lost");
  await labels("Opus");
  const opus = await internals.ensureRun(await item());
  expect((await snapshot(opus.id)).profiles.implementer.model).toBe("opus");
  await labels("Codex");
  expect((await internals.ensureRun(await item())).id).toBe(opus.id);
  expect((await snapshot(opus.id)).profiles.implementer.model).toBe("opus");
  await setRun(f.db, opus.id, "lost");
  const codex = await internals.ensureRun(await item());
  expect((await snapshot(codex.id)).profiles.implementer.model).toBe("acme-codex");
  f.tracker.issueRepositoryHints = async () => {
    throw new Error("Linear offline");
  };
  await setRun(f.db, codex.id, "lost");
  const fallback = await internals.ensureRun(await item());
  expect((await snapshot(fallback.id)).profileLabels).toEqual({ implementer: "Codex" });
  expect((await snapshot(fallback.id)).profiles.implementer.model).toBe("acme-codex");
  expect(f.journal.filter((line) => line.includes("readProfileLabels"))).toHaveLength(1);
});

const presets = {
  Opus: {
    implementer: { agent: "claude", model: "opus" },
    reviewer: { agent: "codex", model: "review" },
  },
  Codex: {
    implementer: { agent: "codex", model: "acme-codex" },
    reviewer: { agent: "claude", model: "review" },
  },
} as const;

type Gate = {
  ensureRun(item: WorkItemRecord): Promise<{ id: string }>;
  checkProfileLabels(item: WorkItemRecord, runId: string): Promise<boolean>;
  remoteAgentForItem(id: string): (input: RunAgentOptions) => Promise<RunAgentResult>;
};

/** A retrying Acme item whose failed run saved old profiles, with labels set in the Linear fake. */
async function labelled() {
  const f = await fixture();
  await writeAgentSettings(f.root, {
    defaults: oldProfiles,
    presets,
  });
  const failed = await f.seed("running");
  await setItem(f.db, failed.item.id, { sessionKey: "acme-session" });
  await setRun(f.db, failed.run.id, "lost");
  const item = async () => (await getWorkItem(f.db, failed.item.id))!;
  const gate = f.orchestrator as unknown as Gate;
  const label = async (profileLabels: { implementer?: string; reviewer?: string }) =>
    f.tracker.repositoryHints.set((await item()).linearIssueId, {
      mentions: [],
      issueLabels: [],
      parentLabels: [],
      projectLabels: [],
      profileLabels,
    });
  const snapshot = async (id: string) => (await storedProfile(f.db, f.root, id))!;
  const bodies = async () =>
    (await listOutbox(f.db)).map((row) => (row.payload as { body?: string }).body ?? "");
  const lose = (id: string) => setRun(f.db, id, "lost");
  return { ...f, item, gate, label, snapshot, bodies, lose };
}

test("an Implementer label starts the run with its preset and names the source once", async () => {
  const f = await labelled();
  await f.label({ implementer: "Opus" });
  const run = await f.gate.ensureRun(await f.item());
  expect((await f.snapshot(run.id)).profiles.implementer).toEqual(presets.Opus.implementer);
  expect((await f.snapshot(run.id)).profiles.labelProblems).toBeUndefined();
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect((await f.bodies()).filter((body) => body === "Implementer: Opus (label)")).toHaveLength(1);
  await f.gate.remoteAgentForItem((await f.item()).id)({
    role: "implementer",
    runId: run.id,
    itemId: (await f.item()).id,
    pawsRoot: f.root,
    worktreePath: f.root,
    prompt: "Implement acme",
    profile: presets.Opus.implementer,
  });
  expect(f.calls.map((call) => call.profile)).toEqual([presets.Opus.implementer]);
});

test("a label that changes the agent is announced by the next run", async () => {
  const f = await labelled();
  await f.label({ implementer: "Opus" });
  const opus = await f.gate.ensureRun(await f.item());
  await f.label({ implementer: "Codex" });
  await f.lose(opus.id);
  const codex = await f.gate.ensureRun(await f.item());
  expect((await f.snapshot(codex.id)).settingsSwitch).toMatchObject({ previousAgent: "claude" });
  await f.gate.remoteAgentForItem((await f.item()).id)({
    role: "implementer",
    runId: codex.id,
    itemId: (await f.item()).id,
    pawsRoot: f.root,
    worktreePath: f.root,
    prompt: "Implement acme",
    profile: presets.Codex.implementer,
  });
  expect(await f.bodies()).toContain(
    "Switched to codex acme-codex from the Implementer label Codex.",
  );
});

test("an unknown label asks, starts nothing, and Use the default holds for the item", async () => {
  const f = await labelled();
  await f.label({ implementer: "Acme unknown" });
  const run = await f.gate.ensureRun(await f.item());
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(false);
  const open = (await findOpenQuestion(f.db, "acme-session"))!;
  expect(open.body).toContain('Implementer label "Acme unknown": no preset has this name');
  expect(open.body).toContain("Available presets: Opus, Codex.");
  expect(open.options).toEqual(["Use the default", "I fixed the label"]);
  expect((await f.item()).state).toBe("awaiting_input");
  expect(
    await f.db.run((q) =>
      q.one(q.orm.select({ status: q.t.run.status }).from(q.t.run).where(eq(q.t.run.id, run.id))),
    ),
  ).toEqual({ status: "ended" });
  await answerQuestion(f.db, open.id, { answer: "Use the default", answeredBy: "acme-user" });
  await setItem(f.db, (await f.item()).id, { state: "running" });
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect((await f.snapshot(run.id)).profiles.implementer).toEqual(oldProfiles.implementer);
  await f.lose(run.id);
  const next = await f.gate.ensureRun(await f.item());
  expect(await f.gate.checkProfileLabels(await f.item(), next.id)).toBe(true);
  expect((await f.snapshot(next.id)).profiles.implementer).toEqual(oldProfiles.implementer);
});

test("I fixed the label reads the corrected label before the run goes on", async () => {
  const f = await labelled();
  await f.label({ implementer: "Acme unknown" });
  const run = await f.gate.ensureRun(await f.item());
  await f.gate.checkProfileLabels(await f.item(), run.id);
  await answerQuestion(f.db, (await findOpenQuestion(f.db, "acme-session"))!.id, {
    answer: "I fixed the label",
    answeredBy: "acme-user",
  });
  await f.label({ implementer: "Opus" });
  await setItem(f.db, (await f.item()).id, { state: "running" });
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect((await f.snapshot(run.id)).profiles.implementer).toEqual(presets.Opus.implementer);
  expect(await f.bodies()).toContain("Implementer: Opus (label)");
});

test("two different preset labels ask the same question", async () => {
  const f = await labelled();
  await f.label({ implementer: "Opus", reviewer: "Codex" });
  const run = await f.gate.ensureRun(await f.item());
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(false);
  const open = (await findOpenQuestion(f.db, "acme-session"))!;
  expect(open.body).toContain('Reviewer label "Codex": another label on this issue names');
  expect(open.options).toEqual(["Use the default", "I fixed the label"]);
});

test("without a Linear session an unusable label fails the item instead of hanging", async () => {
  const f = await labelled();
  await f.label({ implementer: "Acme unknown" });
  const run = await f.gate.ensureRun(await f.item());
  await setItem(f.db, (await f.item()).id, { sessionKey: null });
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(false);
  expect((await f.item()).state).toBe("failed");
});

test("with no previous labels a failed Linear read uses none and journals once", async () => {
  const f = await labelled();
  f.tracker.issueRepositoryHints = async () => {
    throw new Error("Linear offline");
  };
  const run = await f.gate.ensureRun(await f.item());
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect((await f.snapshot(run.id)).profiles.implementer).toEqual(oldProfiles.implementer);
  expect(f.journal.filter((line) => line.includes("readProfileLabels"))).toHaveLength(1);
});

test("a lost job claim propagates without logging a Linear outage", async () => {
  const f = await labelled();
  const item = await f.item();
  const lost = new Error("Job claim is no longer current");
  const { jobContexts } = f.orchestrator as unknown as { jobContexts: Map<string, unknown> };
  jobContexts.set(item.id, {
    signal: AbortSignal.abort(lost),
    isCurrent: async () => false,
    isCurrentSteps: () => syncSteps(() => false),
  });
  f.tracker.issueRepositoryHints = async (_, options) => {
    options?.signal?.throwIfAborted();
    return { mentions: [], issueLabels: [], parentLabels: [], projectLabels: [] };
  };
  await expect(f.gate.ensureRun(item)).rejects.toBe(lost);
  expect(f.journal.filter((line) => line.includes("Linear is unavailable"))).toEqual([]);
});

test("without labels a new run saves the Settings profiles and asks nothing", async () => {
  const f = await labelled();
  await f.label({});
  const run = await f.gate.ensureRun(await f.item());
  expect(await f.gate.checkProfileLabels(await f.item(), run.id)).toBe(true);
  expect((await f.snapshot(run.id)).profiles).toEqual(oldProfiles);
  expect(await findOpenQuestion(f.db, "acme-session")).toBeNull();
  expect((await f.bodies()).filter((body) => body.includes("(label)"))).toEqual([]);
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
