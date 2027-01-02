import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { bindFixtureAccounts, bindFixtureRepository, withInstalledAgents } from "./pglite-fixtures";
import { inferenceModels, TEST_INFERENCE, testInferenceProviders } from "./inference-catalogue";
import { helpers } from "../packages/plugin-openrouter/src/helpers";
import { ownAgents } from "./plugin-sources";
import { listing, TEST_VMS } from "./vm-providers";
import { waitFor } from "./wait-for";
import type { AgentProfile } from "../src/config";
import { expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindLinearSessionTask,
  createAgentAccount,
  ensureLinearSession,
  getRunnerSetupHold,
  holdForRunnerSetup,
  holdIssueVmProviderSteps,
  latestItemIssueVmSteps,
  listItemHolds,
  insertIssueVmSteps,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listOutbox,
  putWorkspaceUser,
  recordLinearInstallation,
  saveRunProfileSteps,
  setCurrentRun,
  syncWorkspaceMember,
  enqueueJob,
  enqueueRunnerSetupCheck,
  enqueueRunnerSetupChecks,
  listJobs,
  syncSteps,
  setWorkspacePayerSteps,
  recordWorkspaceKeyFailureSteps,
  workspaceProviderKeySteps,
  writeAgentAuthSteps,
  postgresDb,
  type Db,
} from "../src/db";
import type { FakeTracker } from "../packages/plugin-linear/src/linear";
import { createAccountManagement, recheckWorkspaceKeys } from "../src/account-management";
import { issueVmPlacementSteps, canCreateIssueVmSteps } from "../src/issue-vm";
import { Orchestrator } from "../src/loop";
import {
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerRunnerSetupNeedSteps,
} from "../src/runner-placement";
import { and, eq } from "drizzle-orm";
import { currentRunnerHost, seed, seedCredential } from "./pglite-fixtures";
import { tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const DAY = 24 * 60 * 60 * 1000;
const START = 1_000;
const ORIGIN = "https://paws.example";

async function workspace(db: Db, role: "admin" | "member" = "member") {
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
  );
  const users: Record<string, string> = {};
  for (const [name, memberRole] of [
    ["other", "admin"],
    ["me", role],
  ] as const) {
    users[name] = await putWorkspaceUser(db, {
      id: name,
      linearUserId: `linear-${name}`,
      name,
      email: `${name}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: users[name]!,
      role: memberRole,
      active: true,
      teamIds: ["team"],
      now: 0,
    });
  }
  for (const agent of ["claude", "codex"] as const) {
    const { id } = await createAgentAccount(db, {
      workspaceId: "ws",
      ownerUserId: users.me!,
      agent,
      now: START,
    });
    await seedCredential(db, id, agent, START);
  }
  await addRunner(db, "theirs", users.other!, START, 1, "none");
  const item = await insertQueuedItem(db, { id: "mine", now: START, sessionKey: "session" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIdentifier: "PAS-1", ownerUserId: users.me! })
      .where(eq(q.t.workItem.id, "mine")),
  );
  await ensureLinearSession(db, {
    sessionId: "session",
    issueId: item.linearIssueId,
    organizationId: "org",
    creatorId: "linear-me",
    now: START,
  });
  await recordLinearInstallation(db, {
    sessionId: "session",
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    teamId: "team",
    observedAtMs: 0,
  });
  await bindLinearSessionTask(db, "session", item.delegationId);
  return users;
}

async function addRunner(
  db: Db,
  id: string,
  ownerId: string,
  seenAt: number,
  ready: number,
  isolation: "issue_vm" | "none" = "issue_vm",
) {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id,
        workspaceId: "ws",
        ownerUserId: ownerId,
        name: id,
        status: "active",
        isolation,
        createdAt: 0,
        lastSeenAt: seenAt,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: id, capacity: 1 }),
    (q) => currentRunnerHost(q, id),
    (q) =>
      q.orm
        .insert(q.t.runnerAgentPolicy)
        .values(["claude", "codex"].map((agent) => ({ runnerId: id, agent }))),
  );
  if (ready) await bindFixtureAccounts(db, id);
}

function seen(db: Db, lastSeenAt: number, id?: string) {
  return seed(db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ lastSeenAt })
      .where(id === undefined ? undefined : eq(q.t.runner.id, id)),
  );
}

async function signIn(db: Db, runnerId: string, agent?: string) {
  await bindFixtureAccounts(db, runnerId, agent);
}

function isolate(db: Db, runnerId: string) {
  return seed(db, (q) =>
    q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, runnerId)),
  );
}

function orchestrator(
  db: Db,
  clock: FakeClock,
  jobs = new JobLoop(db, clock),
  extra: Partial<ConstructorParameters<typeof Orchestrator>[0]> & { tracker?: FakeTracker } = {},
) {
  return new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: withInstalledAgents(db),
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
    publicUrl: ORIGIN,
    ownerHasRunner: (q, itemId, use, now) =>
      itemOwnerHasEligibleRunnerSteps(q, { itemId, ...use, now }),
    runnerSetupNeed: async (itemId, use, now) =>
      db.run((q) => itemOwnerRunnerSetupNeedSteps(q, { itemId, ...use, now })),
    eligibleRunner: async (itemId, use, now) =>
      db.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, ...use, now })),
    ...extra,
  });
}

async function thoughts(db: Db): Promise<string[]> {
  return (await listOutbox(db))
    .map((row) => row.payload as { kind?: string; body?: string })
    .filter((payload) => payload.kind === "thought")
    .map((payload) => payload.body ?? "");
}

async function itemJobs(db: Db, itemId: string): Promise<number> {
  return (await listJobs(db)).filter(
    (job) =>
      (job.status === "pending" || job.status === "running") &&
      (job.payload as { itemId?: string }).itemId === itemId,
  ).length;
}

test("a delegator without a VM, beside another member's free personal runner, is held with one thought for a day", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const jobs = new JobLoop(db, clock);
  const paws = orchestrator(db, clock, jobs);
  try {
    const users = await workspace(db);
    await paws.reconcileExecution();
    await paws.reconcileExecution();
    expect(await getRunnerSetupHold(db, "mine")).toMatchObject({
      reason: "no-runner",
      ownerUserId: users.me,
    });
    expect(await thoughts(db)).toEqual([HOLD_LINE]);
    expect(await itemJobs(db, "mine")).toBe(0);

    const outbox = (await listOutbox(db)).length;
    for (const step of [60_000, 60 * 60_000, DAY]) {
      clock.advance(step);
      await seen(db, clock.now());
      await paws.reconcileExecution();
    }
    expect((await getWorkItem(db, "mine"))?.state).toBe("queued");
    expect((await listOutbox(db)).length).toBe(outbox);
    expect(await itemJobs(db, "mine")).toBe(0);

    await addRunner(db, "own", users.me!, clock.now(), 1);
    await paws.reconcileExecution();
    expect(await itemJobs(db, "mine")).toBe(0);
    while ((await jobs.tick([JOB_KIND.runnerSetupCheck])) !== null);
    expect(await getRunnerSetupHold(db, "mine")).toBeNull();
    expect(await itemJobs(db, "mine")).toBe(1);
  } finally {
    await paws.shutdown();
    await close();
  }
});

test("a delegator whose own runner needs its agent signed in hears the runner and the agent", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const paws = orchestrator(db, clock);
  try {
    const users = await workspace(db);
    await addRunner(db, "own-vm", users.me!, START, 0);
    await paws.reconcileExecution();
    expect(await getRunnerSetupHold(db, "mine")).toMatchObject({
      reason: "agent-not-signed-in",
      runnerId: "own-vm",
    });
    expect(await thoughts(db)).toHaveLength(1);
    expect((await thoughts(db))[0]).toMatch(
      /^Your runner own-vm needs a healthy bound (Claude|Codex) account\. Add or bind an account in Settings › Agent accounts; I'll start right after\.$/,
    );
  } finally {
    await paws.shutdown();
    await close();
  }
});

test("an issue-VM item whose only sign-in expired is held before any VM is created", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const requested: (boolean | undefined)[] = [];
  const paws = orchestrator(db, clock, new JobLoop(db, clock), {
    canCreateIssueVm: async () => true,
    store: withInstalledAgents(db, ["claude"]),
    issueVm: (_q, _itemId, _now, options) =>
      syncSteps(() => {
        requested.push(options?.create);
        return null;
      }),
  });
  try {
    const users = await workspace(db);
    const [claude] = (await db.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.agentAccount.id })
          .from(q.t.agentAccount)
          .where(
            and(eq(q.t.agentAccount.ownerUserId, users.me!), eq(q.t.agentAccount.agent, "claude")),
          ),
      ),
    ))!;
    await db.transaction((q) =>
      writeAgentAuthSteps(
        q,
        claude!.id,
        JSON.stringify({ health: "auth-expired", version: 1, failures: 1 }),
      ),
    );
    await paws.reconcileExecution();
    expect(await getRunnerSetupHold(db, "mine")).toMatchObject({
      reason: "sign-in-expired",
      agent: "claude",
    });
    expect(await thoughts(db)).toEqual([
      `Your Claude sign-in was rejected by the provider. Sign in again in Settings › Agent accounts: ${ORIGIN}/dashboard/settings/agent-accounts. I'll start as soon as it works.`,
    ]);
    clock.advance(60_000);
    await paws.recheckRunnerSetup();
    expect((await getRunnerSetupHold(db, "mine"))?.reason).toBe("sign-in-expired");
    expect(requested.filter((create) => create !== false)).toEqual([]);
  } finally {
    await paws.shutdown();
    await close();
  }
});

for (const missing of [false, true]) {
  test(`the owner cap waits for ${missing ? "a missing account" : "capacity, not setup"}`, async () => {
    const { db, close } = await tempStore();
    const clock = new FakeClock(START);
    const paws = orchestrator(db, clock, new JobLoop(db, clock), {
      scheduling: async () => ({ ownerCap: 1 }),
      ...(missing
        ? {
            ownerHasRunner: () => syncSteps(() => "no-agent-account" as const),
            runnerSetupNeed: async () => ({ reason: "no-agent-account" as const, agent: "claude" }),
          }
        : {}),
    });
    try {
      const users = await workspace(db);
      await insertQueuedItem(db, { id: "busy", now: START - 1 });
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ ownerUserId: users.me, state: "running" })
          .where(eq(q.t.workItem.id, "busy")),
      );
      await paws.reconcileExecution();
      const hold = await getRunnerSetupHold(db, "mine");
      if (missing) expect(hold?.reason).toBe("no-agent-account");
      else {
        expect(hold).toBeNull();
        expect(await listItemHolds(db)).toContainEqual({
          itemId: "mine",
          reason: "cap",
          blockers: [],
        });
        expect(await thoughts(db)).not.toContain(HOLD_LINE);
      }
    } finally {
      await paws.shutdown();
      await close();
    }
  });
}

for (const scenario of ["unconfigured", "refused", "available", "full"]) {
  test(`runner setup checks issue VM readiness for the owner when ${scenario}`, async () => {
    const { db, close } = await tempStore();
    const clock = new FakeClock(START);
    const store = withInstalledAgents(db);
    const users = await workspace(db);
    const owner = { workspaceId: "ws", memberUserId: users.me! };
    const providers: string[] = scenario === "unconfigured" ? [] : ["boat"];
    let placement = false;
    const paws = orchestrator(db, clock, new JobLoop(db, clock), {
      store,
      canCreateIssueVm: async (id, at) => {
        expect(id).toBe("mine");
        return store.run((q) =>
          canCreateIssueVmSteps(q, { ...owner, providers, at, requireSlot: true }),
        );
      },
      issueVm: (q, itemId, now, opts) =>
        placement
          ? issueVmPlacementSteps(q, {
              ...owner,
              providers,
              itemId,
              now,
              repository: listing("boat"),
              create: opts?.create,
            })
          : syncSteps(() => null),
    });
    try {
      if (scenario === "refused")
        await db.transaction((q) =>
          holdIssueVmProviderSteps(q, {
            workspaceId: "ws",
            provider: "boat",
            since: START,
            until: START + 120_000,
            status: 402,
            message: "refused",
          }),
        );
      if (scenario === "full")
        for (const id of ["one", "two"]) {
          await insertQueuedItem(db, { id, now: START });
          await db.transaction((q) =>
            insertIssueVmSteps(q, { ...owner, itemId: id, provider: "boat", now: START }),
          );
          await seed(db, (q) =>
            q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, id)),
          );
        }
      await paws.reconcileExecution();
      if (scenario === "available") {
        expect(await getRunnerSetupHold(db, "mine")).toBeNull();
        expect(await thoughts(db)).toEqual([]);
        return;
      }
      expect(await getRunnerSetupHold(db, "mine")).toMatchObject({ reason: "no-runner" });
      clock.advance(60_000);
      await paws.recheckRunnerSetup();
      expect(await getRunnerSetupHold(db, "mine")).toMatchObject({ reason: "no-runner" });
      expect(await db.run((q) => latestItemIssueVmSteps(q, "mine"))).toBeNull();
      if (scenario === "full") {
        expect((await thoughts(db)).join(" ")).toContain("issue VM limit");
        await seed(db, (q) =>
          q.orm
            .update(q.t.issueVm)
            .set({ state: "deleted", deletedAt: clock.now() })
            .where(eq(q.t.issueVm.itemId, "one")),
        );
      }
      if (!providers.length) providers.push("boat");
      placement = true;
      clock.advance(60_000);
      await seen(db, clock.now());
      await paws.recheckRunnerSetup();
      const vm = await db.run((q) => latestItemIssueVmSteps(q, "mine"));
      expect(await getRunnerSetupHold(db, "mine")).toBeNull();
      expect(vm).toMatchObject({ ...owner, provider: "boat" });
      await paws.reconcileExecution();
      expect(await getRunnerSetupHold(db, "mine")).toBeNull();
      expect((await db.run((q) => latestItemIssueVmSteps(q, "mine")))?.id).toBe(vm!.id);
    } finally {
      await paws.shutdown();
      await close();
    }
  });
}

const HOLD_LINE =
  "No runner or issue VM is available to you yet. Ask a workspace admin to set up issue VMs. I'll start as soon as one is available.";

test("an admin without a runner or issue VMs gets the Issue VMs link", async () => {
  const { db, close } = await tempStore();
  const paws = orchestrator(db, new FakeClock(START));
  try {
    await workspace(db, "admin");
    await paws.reconcileExecution();
    expect(await getRunnerSetupHold(db, "mine")).toMatchObject({ reason: "no-runner" });
    expect(await thoughts(db)).toEqual([
      `You don't have a runner Paws can use yet. Set up a VM host or cloud issue VMs here: ${ORIGIN}/dashboard/workspace/virtual-machines. I'll start on my own once it's ready.`,
    ]);
  } finally {
    await paws.shutdown();
    await close();
  }
});

async function checkJobs(db: Db): Promise<string[]> {
  return (await listJobs(db))
    .filter((job) => job.queue === JOB_KIND.runnerSetupCheck && job.status === "pending")
    .map((job) => (job.payload as { ownerUserId: string }).ownerUserId);
}

function forgetChecks(db: Db) {
  return seed(db, (q) => q.orm.delete(q.t.job).where(eq(q.t.job.queue, JOB_KIND.runnerSetupCheck)));
}

async function held(
  prepare: (db: Db, users: Record<string, string>, now: number) => Promise<void>,
) {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const jobs = new JobLoop(db, clock);
  const paws = orchestrator(db, clock, jobs);
  const users = await workspace(db);
  await paws.reconcileExecution();
  expect(await getRunnerSetupHold(db, "mine")).not.toBeNull();
  await prepare(db, users, clock.now());
  while ((await jobs.tick([JOB_KIND.runnerSetupCheck])) !== null);
  // Why: The prepared state alone is not enough, or the fixture would have resumed already.
  expect(await getRunnerSetupHold(db, "mine")).not.toBeNull();
  await forgetChecks(db);
  return {
    db,
    clock,
    users,
    jobs,
    async runChecks() {
      let ran = 0;
      while ((await jobs.tick([JOB_KIND.runnerSetupCheck])) !== null) ran += 1;
      return ran;
    },
    async close() {
      await paws.shutdown();
      await close();
    },
  };
}

const TRIGGERS: {
  name: string;
  prepare: (db: Db, users: Record<string, string>, now: number) => Promise<void>;
  fire: (db: Db, users: Record<string, string>, now: number) => Promise<void>;
  runner: string;
}[] = [
  {
    name: "their issue VM runner enrolls",
    async prepare() {},
    async fire(db, users, now) {
      await addRunner(db, "own", users.me!, now, 1);
    },
    runner: "own",
  },
  {
    name: "their runner heartbeats back online",
    async prepare(db, users, now) {
      await addRunner(db, "own", users.me!, now - 10 * 60_000, 1);
    },
    async fire(db, _users, now) {
      await seen(db, now, "own");
    },
    runner: "own",
  },
  {
    name: "an agent becomes ready on their runner",
    async prepare(db, users, now) {
      await addRunner(db, "own", users.me!, now, 0);
    },
    async fire(db) {
      await signIn(db, "own");
    },
    runner: "own",
  },
  {
    name: "another member's issue VM runner heartbeats back online",
    async prepare(db, _users, now) {
      await seen(db, now - 10 * 60_000, "theirs");
      await isolate(db, "theirs");
    },
    async fire(db, _users, now) {
      await seen(db, now, "theirs");
    },
    runner: "theirs",
  },
];

for (const trigger of TRIGGERS)
  test(`${trigger.name} resumes the held item in one job run`, async () => {
    const fixture = await held(trigger.prepare);
    try {
      const { db, users, clock } = fixture;
      expect(await checkJobs(db)).toEqual([]);
      await trigger.fire(db, users, clock.now());
      await enqueueRunnerSetupCheck(db, users.me!, clock.now());
      expect(await checkJobs(db)).toEqual([users.me!]);
      expect(await fixture.runChecks()).toBe(1);
      expect(await getRunnerSetupHold(db, "mine")).toBeNull();
      expect(await thoughts(db)).toEqual([HOLD_LINE, `Starting PAS-1 on ${trigger.runner}.`]);
      expect(await itemJobs(db, "mine")).toBe(1);
    } finally {
      await fixture.close();
    }
  });

test("binding healthy accounts to their runner resumes the item held for it", async () => {
  const fixture = await held(async (db, users, now) => {
    await addRunner(db, "own", users.me!, now, 0);
    await holdForRunnerSetup(db, {
      itemId: "mine",
      ownerUserId: users.me!,
      reason: "agent-not-signed-in",
      runnerId: "own",
      agent: "claude",
      now,
    });
  });
  try {
    const { db, users } = fixture;
    expect((await getRunnerSetupHold(db, "mine"))?.reason).toBe("agent-not-signed-in");
    await signIn(db, "own");
    expect(await checkJobs(db)).toEqual([users.me!]);
    expect(await fixture.runChecks()).toBe(1);
    expect(await getRunnerSetupHold(db, "mine")).toBeNull();
    expect(await itemJobs(db, "mine")).toBe(1);
  } finally {
    await fixture.close();
  }
});

test("startup resumes an item held before its runner became ready", async () => {
  const fixture = await held((db, users, now) => addRunner(db, "own", users.me!, now, 0));
  try {
    const { db, users, clock } = fixture;
    await signIn(db, "own");
    await forgetChecks(db);
    expect(await checkJobs(db)).toEqual([]);
    await enqueueRunnerSetupChecks(db, clock.now());
    await enqueueRunnerSetupChecks(db, clock.now());
    expect(await checkJobs(db)).toEqual([users.me!]);
    expect(await fixture.runChecks()).toBe(1);
    expect(await getRunnerSetupHold(db, "mine")).toBeNull();
    expect(await itemJobs(db, "mine")).toBe(1);
  } finally {
    await fixture.close();
  }
});

test("a runner that becomes usable for another member leaves this member's hold alone", async () => {
  const fixture = await held(async () => {});
  try {
    const { db, users, clock } = fixture;
    await addRunner(db, "third", users.other!, clock.now(), 1, "none");
    await seen(db, clock.now() + 120_000, "theirs");
    await enqueueRunnerSetupCheck(db, users.me!, clock.now());
    expect(await checkJobs(db)).toEqual([users.me!]);
    await fixture.runChecks();
    expect(await getRunnerSetupHold(db, "mine")).not.toBeNull();
    expect(await thoughts(db)).toEqual([HOLD_LINE]);
    expect(await itemJobs(db, "mine")).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("the member's own personal runner leaves the item held for an issue VM", async () => {
  const fixture = await held(async () => {});
  try {
    const { db, users, clock } = fixture;
    await addRunner(db, "own", users.me!, clock.now(), 1, "none");
    await enqueueRunnerSetupCheck(db, users.me!, clock.now());
    expect(await fixture.runChecks()).toBe(1);
    expect(await getRunnerSetupHold(db, "mine")).toMatchObject({ reason: "no-runner" });
    expect(await thoughts(db)).toEqual([HOLD_LINE]);
    expect(await itemJobs(db, "mine")).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("two triggers at once resume the item once", async () => {
  const fixture = await held((db, users, now) =>
    addRunner(db, "own", users.me!, now - 10 * 60_000, 0),
  );
  try {
    const { db, users, clock } = fixture;
    await seen(db, clock.now(), "own");
    await enqueueRunnerSetupCheck(db, users.me!, clock.now());
    await signIn(db, "own");
    await enqueueRunnerSetupCheck(db, users.me!, clock.now());
    expect(await checkJobs(db)).toEqual([users.me!]);
    await enqueueJob(db, {
      queue: JOB_KIND.runnerSetupCheck,
      payload: { ownerUserId: users.me! },
      runAt: 0,
      now: 0,
    });
    await Promise.all([
      fixture.jobs.tick([JOB_KIND.runnerSetupCheck]),
      fixture.jobs.tick([JOB_KIND.runnerSetupCheck]),
    ]);
    expect(await checkJobs(db)).toEqual([]);
    expect(await getRunnerSetupHold(db, "mine")).toBeNull();
    expect(await thoughts(db)).toEqual([HOLD_LINE, "Starting PAS-1 on own."]);
    expect(await itemJobs(db, "mine")).toBe(1);
  } finally {
    await fixture.close();
  }
});

/* Why: An item whose paws.yaml a test can change while the item is held. */
test("a stopping Paws waits for the repository file that a queue pass started reading", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const order: string[] = [];
  const reading = Promise.withResolvers<void>();
  const file = Promise.withResolvers<void>();
  const paws = orchestrator(db, clock, new JobLoop(db, clock), {
    itemRunners: () => syncSteps(() => ({ missing: "discard" as const })),
    readRepositoryConfig: async () => {
      reading.resolve();
      await file.promise;
      for (let look = 0; look < 20; look++) await getWorkItem(db, "mine");
      order.push("read");
      return { vm: { packages: [] } };
    },
  });
  try {
    await workspace(db);
    await bindFixtureRepository(db, "mine");
    await paws.reconcileExecution();
    await reading.promise;
    const stopped = paws.shutdown().then(() => order.push("stopped"));
    file.resolve();
    await stopped;
    expect(order).toEqual(["read", "stopped"]);
  } finally {
    file.resolve();
    await paws.shutdown();
    await close();
  }
});

async function heldForSignIn(implementer: AgentProfile) {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const jobs = new JobLoop(db, clock);
  const agents = ["claude", "codex"].map((id) => ({ id, label: id, version: "1.0.0" }));
  const store = postgresDb(db.orm, TEST_AGENTS, TEST_VMS, TEST_SIGN_INS, () => agents, {
    ...TEST_INFERENCE,
    providers: TEST_INFERENCE.providers.map((provider) =>
      provider.name === "north" ? { ...provider, helpers } : provider,
    ),
  });
  const file = {
    implementer,
    reviewer: { agent: "codex", model: null } as AgentProfile,
    readable: true,
  };
  const unreadable = new Set<string>();
  const paws = orchestrator(db, clock, jobs, {
    store,
    readRepositoryConfig: async () =>
      file.readable
        ? {
            vm: { packages: [] },
            agents: {
              implementer: file.implementer,
              reviewer: file.reviewer,
            },
          }
        : { vm: { packages: [] }, kind: "unavailable" as const, error: "GitHub is down" },
    itemRunners: () => syncSteps(() => ({ missing: "discard" as const })),
    eligibleRunner: async (itemId, use, now) => {
      if (unreadable.has(itemId)) throw new Error(`${itemId} can't be read`);
      return db.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, ...use, now }));
    },
  });
  const users = await workspace(db);
  await bindFixtureRepository(db, "mine");
  await seed(db, inferenceModels("north", { model: "maker/one" }));
  const claude = (set: { enabled?: number; auth?: "api_key"; signInMethod?: string | null }) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.agentAccount)
        .set(set)
        .where(
          and(eq(q.t.agentAccount.ownerUserId, users.me!), eq(q.t.agentAccount.agent, "claude")),
        ),
    );
  await claude({ enabled: 0 });
  await waitFor(async () => {
    await paws.reconcileExecution();
    return (await getRunnerSetupHold(db, "mine")) !== null;
  });
  const checks = async () => {
    while ((await jobs.tick([JOB_KIND.runnerSetupCheck])) !== null);
  };
  await checks();
  return {
    db,
    store,
    users,
    clock,
    file,
    unreadable,
    claude,
    asked: async () =>
      (await thoughts(db)).filter((body) => body.includes("Settings › Agent accounts")),
    hold: () => getRunnerSetupHold(db, "mine"),
    // Why: A minute later the file that Paws read for this item no longer counts.
    async recheck() {
      clock.advance(60_001);
      await paws.recheckRunnerSetup();
      await checks();
    },
    async close() {
      await paws.shutdown();
      await close();
    },
  };
}

const PLAN = { agent: "claude", model: null } as const;
const NORTH = { agent: "claude", provider: "north", model: "maker/one" } as const;

test("held work starts once paws.yaml names a provider whose key is saved", async () => {
  const work = await heldForSignIn(PLAN);
  try {
    expect(await work.hold()).toMatchObject({ agent: "claude", provider: "anthropic" });
    await work.claude({ enabled: 1, auth: "api_key", signInMethod: "north" });
    await work.recheck();
    expect(await work.hold()).toMatchObject({ agent: "claude", provider: "anthropic" });
    work.file.implementer = NORTH;
    await work.recheck();
    expect(await work.hold()).toBeNull();
  } finally {
    await work.close();
  }
});

test("held work says what it waits for now when paws.yaml changes, once", async () => {
  const work = await heldForSignIn(PLAN);
  try {
    expect(await work.asked()).toHaveLength(1);
    work.file.implementer = NORTH;
    await work.recheck();
    await work.recheck();
    expect(await work.hold()).toMatchObject({ agent: "claude", provider: "north" });
    const asked = await work.asked();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toStartWith("Claude needs your North API key, and Paws has none yet.");
    await work.claude({ enabled: 1, auth: "api_key", signInMethod: "north" });
    await work.recheck();
    expect(await work.hold()).toBeNull();
  } finally {
    await work.close();
  }
});

test("work held for the reviewer's refused login waits until that login works, and says so once", async () => {
  const work = await heldForSignIn(PLAN);
  try {
    const { db, users, clock } = work;
    const codex = await db.run((q) =>
      q.one(
        q.orm
          .select({ id: q.t.agentAccount.id })
          .from(q.t.agentAccount)
          .where(
            and(eq(q.t.agentAccount.ownerUserId, users.me!), eq(q.t.agentAccount.agent, "codex")),
          ),
      ),
    );
    const health = (value: object) =>
      db.transaction((q) => writeAgentAuthSteps(q, codex!.id, JSON.stringify(value)));
    await work.claude({ enabled: 1 });
    await health({ health: "auth-expired", version: 1, failures: 1 });
    await holdForRunnerSetup(db, {
      itemId: "mine",
      ownerUserId: users.me!,
      reason: "no-agent-account",
      agent: "codex",
      provider: "openai",
      now: clock.now(),
    });
    const before = await work.asked();
    await work.recheck();
    await work.recheck();
    expect(await work.hold()).toMatchObject({ reason: "sign-in-expired", agent: "codex" });
    expect((await work.asked()).slice(before.length)).toEqual([
      `Your Codex sign-in was rejected by the provider. Sign in again in Settings › Agent accounts: ${ORIGIN}/dashboard/settings/agent-accounts. I'll start as soon as it works.`,
    ]);
    await health({ health: "ok", version: 1, failures: 0 });
    await work.recheck();
    expect(await work.hold()).toBeNull();
  } finally {
    await work.close();
  }
});

test("held work asks again each time that paws.yaml goes back to a missing login", async () => {
  const work = await heldForSignIn(PLAN);
  try {
    for (const implementer of [NORTH, PLAN, NORTH]) {
      work.file.implementer = implementer;
      await work.recheck();
      await work.recheck();
    }
    const asked = await work.asked();
    expect(asked).toHaveLength(4);
    expect(asked[2]).toBe(asked[0]!);
    expect(asked[3]).toBe(asked[1]!);
  } finally {
    await work.close();
  }
});

test("held work names the workspace's admin once the workspace pays", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    await seed(work.db, inferenceModels("north", { model: "maker/two" }));
    work.file.reviewer = { agent: "codex", provider: "north", model: "maker/two" };
    await work.db.transaction((q) =>
      setWorkspacePayerSteps(q, {
        workspaceId: "ws",
        userId: work.users.other!,
        payer: "workspace",
        now: work.clock.now(),
      }),
    );
    await work.recheck();
    await work.recheck();
    expect((await thoughts(work.db)).filter((body) => body.includes("workspace admin"))).toEqual([
      "The workspace pays for this work and has no North API key yet. Ask a workspace admin to add one. I'll start as soon as it's saved.",
    ]);
  } finally {
    await work.close();
  }
});

test("an item that can't be checked doesn't keep other held work waiting", async () => {
  const work = await heldForSignIn(PLAN);
  try {
    const { db, users } = work;
    await insertQueuedItem(db, { id: "broken", now: START, sessionKey: "broken" });
    await holdForRunnerSetup(db, {
      itemId: "broken",
      ownerUserId: users.me!,
      reason: "agent-not-signed-in",
      runnerId: "own",
      agent: "claude",
      now: 0,
    });
    work.unreadable.add("broken");
    await work.claude({ enabled: 1 });
    await work.recheck();
    expect(await work.hold()).toBeNull();
    expect(await getRunnerSetupHold(db, "broken")).not.toBeNull();
  } finally {
    await work.close();
  }
});

test("work held for a provider's key starts with a plan login once paws.yaml drops the provider", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    expect(await work.hold()).toMatchObject({ agent: "claude", provider: "north" });
    await work.claude({ enabled: 1 });
    work.file.implementer = PLAN;
    work.file.readable = false;
    await work.recheck();
    expect(await work.hold()).toMatchObject({ agent: "claude", provider: "north" });
    work.file.readable = true;
    await work.recheck();
    await work.recheck();
    expect(await work.hold()).toBeNull();
    expect(await work.asked()).toHaveLength(1);
  } finally {
    await work.close();
  }
});

test("work whose run already started keeps waiting for that run's key when paws.yaml changes", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    const { db, clock, users } = work;
    const now = clock.now();
    const run = await insertRun(db, { itemId: "mine", agent: "claude", status: "lost", now });
    const { implementer, reviewer } = work.file;
    await db.run((q) =>
      saveRunProfileSteps(q, run.id, { profiles: { implementer, reviewer } }, now),
    );
    await setCurrentRun(db, "mine", run.id);
    await holdForRunnerSetup(db, {
      itemId: "mine",
      ownerUserId: users.me!,
      reason: "no-agent-account",
      agent: "claude",
      provider: "north",
      runId: run.id,
      now,
    });
    await work.claude({ enabled: 1 });
    work.file.implementer = PLAN;
    await work.recheck();
    await work.recheck();
    expect(await work.hold()).toMatchObject({ provider: "north", runId: run.id });
    expect(await work.asked()).toHaveLength(1);
    await work.claude({ auth: "api_key", signInMethod: "north" });
    await work.recheck();
    await work.recheck();
    expect(await work.hold()).toBeNull();
    expect(await work.asked()).toHaveLength(1);
  } finally {
    await work.close();
  }
});

type HeldWork = Awaited<ReturnType<typeof heldForSignIn>>;

async function setPayer(work: HeldWork, payer: "member" | "workspace") {
  await work.db.transaction((q) =>
    setWorkspacePayerSteps(q, {
      workspaceId: "ws",
      userId: work.users.other!,
      payer,
      now: work.clock.now(),
    }),
  );
}

// Why: The work started while the workspace paid, and the workspace has no key that works.
async function heldForWorkspaceKey(work: HeldWork) {
  await setPayer(work, "workspace");
  await seed(work.db, (q) =>
    q.orm.update(q.t.workItem).set({ paidBy: "workspace" }).where(eq(q.t.workItem.id, "mine")),
  );
  await work.recheck();
}

const paidBy = async (work: HeldWork) =>
  (await work.db.run((q) =>
    q.one(
      q.orm
        .select({ paidBy: q.t.workItem.paidBy })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.id, "mine")),
    ),
  ))!.paidBy;

const NORTH_KEY = { enabled: 1, auth: "api_key", signInMethod: "north" } as const;

test("work held for the workspace's key asks the member to sign in once members pay, then starts", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    await heldForWorkspaceKey(work);
    expect(await work.hold()).toMatchObject({ provider: "north", workspacePays: true });
    const before = await work.asked();

    await setPayer(work, "member");
    await work.recheck();
    await work.recheck();
    expect(await paidBy(work)).toBe("member");
    expect(await work.hold()).toMatchObject({ provider: "north", workspacePays: false });
    const asked = (await work.asked()).slice(before.length);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toStartWith("Claude needs your North API key, and Paws has none yet.");

    await work.claude(NORTH_KEY);
    await work.recheck();
    expect(await work.hold()).toBeNull();
  } finally {
    await work.close();
  }
});

test("work held for the workspace's key starts at once when members pay and theirs is saved", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    await heldForWorkspaceKey(work);
    await work.claude(NORTH_KEY);
    await work.recheck();
    // Security: The member's key doesn't pay while the workspace pays.
    expect(await work.hold()).toMatchObject({ workspacePays: true });
    expect(await paidBy(work)).toBe("workspace");
    const before = await work.asked();

    await setPayer(work, "member");
    await work.recheck();
    expect(await work.hold()).toBeNull();
    expect(await paidBy(work)).toBe("member");
    expect(await work.asked()).toEqual(before);
  } finally {
    await work.close();
  }
});

test("moved work also waits for the sign-in that its reviewer needs", async () => {
  const work = await heldForSignIn(NORTH);
  try {
    await seed(work.db, inferenceModels("north", { model: "maker/two" }));
    work.file.reviewer = { agent: "codex", provider: "north", model: "maker/two" };
    await heldForWorkspaceKey(work);
    await work.claude(NORTH_KEY);
    await setPayer(work, "member");
    await work.recheck();
    expect(await work.hold()).toMatchObject({ agent: "codex", workspacePays: false });
    expect((await work.asked()).at(-1)).toStartWith("Codex needs your North API key for reviews");
  } finally {
    await work.close();
  }
});

for (const started of [false, true])
  for (const fix of ["credit", "new key"] as const)
    test(`${started ? "started" : "queued"} work held for a used-up workspace key goes on by itself after ${fix}`, async () => {
      const work = await heldForSignIn(NORTH);
      try {
        const { db, store, clock } = work;
        // Why: One key serves both agents, so the reviewer waits for it and gets it back too.
        await seed(db, inferenceModels("north", { model: "maker/two" }));
        work.file.reviewer = { agent: "codex", provider: "north", model: "maker/two" };
        const agents = ownAgents();
        const { providers: inferenceProviders } = testInferenceProviders(["sk-old", "sk-new"]);
        const host = { store, secretsDir: tempHome(), inferenceProviders, now: () => clock.now() };
        const accounts = createAccountManagement({
          ...host,
          ...{ providers: agents, agents: () => agents },
          canRunWork: async () => true,
        });
        const admin = { workspaceId: "ws", userId: work.users.other!, role: "admin" as const };
        const saveKey = async (key: string) =>
          expect(
            (await accounts(
              new Request(
                "https://paws.invalid/api/runners/agent-accounts/workspace/provider-keys/north",
                { method: "PUT", body: JSON.stringify({ key }) },
              ),
              { ...admin, teamIds: [], authenticatedAt: 1 },
            ))!.status,
          ).toBe(200);
        let funded = false;
        const send = (async () =>
          funded
            ? Response.json({
                ...{ type: "message", id: "m", model: "m", role: "assistant" },
                ...{ stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] },
                usage: { input_tokens: 9, output_tokens: 1 },
              })
            : Response.json(
                { error: { message: "Your credit balance is too low." } },
                { status: 400 },
              )) as unknown as typeof fetch;
        const checkKeys = async () => {
          clock.advance(11 * 60_000);
          await recheckWorkspaceKeys({ ...host, fetch: send });
          await work.recheck();
        };

        await saveKey("sk-old");
        clock.advance(1);
        await store.transaction(function* (q) {
          for (const accountId of (yield* workspaceProviderKeySteps(q, "ws", "north")).accountIds)
            yield* recordWorkspaceKeyFailureSteps(q, {
              ...{ accountId, usedUp: true, model: "maker/one" },
              ...{ startedAt: clock.now(), now: clock.now() },
            });
        });
        if (started) {
          const at = clock.now();
          const run = await insertRun(db, {
            ...{ itemId: "mine", agent: "claude", status: "lost", now: at },
          });
          const { implementer, reviewer } = work.file;
          await db.run((q) =>
            saveRunProfileSteps(q, run.id, { profiles: { implementer, reviewer } }, at),
          );
          await setCurrentRun(db, "mine", run.id);
        }
        await heldForWorkspaceKey(work);
        await checkKeys();
        expect(await work.hold()).toMatchObject({ provider: "north", workspacePays: true });
        const told = async () => (await thoughts(db)).filter((body) => body.includes("North"));
        const before = await told();
        expect(before.at(-1)).toBe(
          "Waiting for the workspace's North key. An admin has been told.",
        );

        if (fix === "credit") funded = true;
        else await saveKey("sk-new");
        await checkKeys();
        expect(await work.hold()).toBeNull();
        expect(await told()).toEqual(before);
      } finally {
        await work.close();
      }
    });
