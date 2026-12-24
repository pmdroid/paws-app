import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { createAccountManagement, recheckWorkspaceKeys } from "../src/account-management";
import { accountProvider, fakeApiKeyProvider } from "../src/agent-auth";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  getRunnerSetupHold,
  insertQueuedItem,
  JobLoop,
  listAgentBindings,
  listOutbox,
  OutboxDispatcher,
  putWorkspaceUser,
  setWorkspacePayerSteps,
  syncWorkspaceMember,
} from "../src/db";
import { currentPhasesForItemsSteps } from "../src/item-phase";
import { Orchestrator } from "../src/loop";
import {
  createRunnerPlacement,
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerRunnerSetupNeedSteps,
} from "../src/runner-placement";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { startDashboardFixture, type DashboardFixture } from "./dashboard-fixture";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { currentRunnerHost, reportFixtureBindings, seed } from "./pglite-fixtures";

const ITEMS = ["one", "two", "three"];
const WAIT_LINE = "Waiting for the workspace's Claude key. An admin has been told.";
const MINUTE = 60_000;

let fixture: DashboardFixture;
let paws: Orchestrator;
let jobs: JobLoop;
let clock: FakeClock;
let secretsDir: string;
const provider = fakeApiKeyProvider([]);
let accepted: ReturnType<typeof fakeApiKeyProvider>;
const agentProvider = (agent: string) =>
  accountProvider(agent, Date.now, undefined, (url, init) => {
    provider.calls.push({ url, headers: {} });
    return accepted.request(url, init);
  });

beforeEach(async () => {
  fixture = await startDashboardFixture();
  const { db } = fixture;
  clock = new FakeClock(Date.now());
  secretsDir = tempHome();
  provider.calls.length = 0;
  accepted = fakeApiKeyProvider(["sk-old", "sk-new"]);
  jobs = new JobLoop(db, clock);
  paws = new Orchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
    ownerHasRunner: (q, itemId, agent, now) =>
      itemOwnerHasEligibleRunnerSteps(q, { itemId, agent, now }),
    runnerSetupNeed: async (itemId, agent, now) =>
      db.run((q) => itemOwnerRunnerSetupNeedSteps(q, { itemId, agent, now })),
    eligibleRunner: async (itemId, agent, now) =>
      db.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, agent, now })),
  });
  const now = clock.now();
  await db.transaction((q) =>
    setWorkspacePayerSteps(q, {
      workspaceId: "workspace",
      userId: "admin",
      payer: "workspace",
      now,
    }),
  );
  for (const id of ITEMS) {
    await seed(db, (q) =>
      q.orm.insert(q.t.linearSession).values({
        sessionId: `session-${id}`,
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        teamId: "team",
        installationObservedAt: 1,
        createdAt: 0,
      }),
    );
    await insertQueuedItem(db, { id, sessionKey: `session-${id}`, title: id, now });
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ ownerUserId: "member", paidBy: "workspace" })
          .where(eq(q.t.workItem.id, id)),
      (q) =>
        q.orm.insert(q.t.runner).values({
          id: `vm-${id}`,
          workspaceId: "workspace",
          ownerUserId: "member",
          name: `vm-${id}`,
          status: "active",
          isolation: "issue_vm",
          createdAt: now,
          lastSeenAt: now,
        }),
      (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: `vm-${id}`, capacity: 1 }),
      (q) => currentRunnerHost(q, `vm-${id}`, now),
      (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: `vm-${id}`, agent: "claude" }),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: `issue-${id}`,
          itemId: id,
          workspaceId: "workspace",
          memberUserId: "member",
          runnerId: `vm-${id}`,
          provider: "boat",
          state: "awake",
          createdAt: now,
          stateAt: now,
        }),
    );
  }
  expect((await saveKey("sk-old")).status).toBe(200);
  for (const id of ITEMS) await reportFixtureBindings(db, "workspace", `vm-${id}`, now);
});

afterEach(async () => {
  await paws.shutdown();
  await fixture.close();
});

async function saveKey(key: string) {
  const api = createAccountManagement({
    store: fixture.db,
    secretsDir,
    requiredAgents: () => ["claude"],
    provider: agentProvider,
    now: () => clock.now(),
  });
  const request = new Request(
    "https://paws.invalid/api/runners/agent-accounts/workspace-keys/claude",
    { method: "PUT", body: JSON.stringify({ key }) },
  );
  return (await api(request, {
    workspaceId: "workspace",
    userId: "admin",
    role: "admin",
    teamIds: [],
    authenticatedAt: 1,
  }))!;
}

let turns = 0;
async function failTurn(
  item: string,
  outcome: { authRequired: boolean; errorMessage: string },
  startedAt = clock.now(),
) {
  const { db } = fixture;
  const runnerId = `vm-${item}`;
  const binding = (await listAgentBindings(db, "workspace")).find(
    (row) => row.runnerId === runnerId && row.removedAt === null,
  )!;
  const commandId = `turn-${++turns}`;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runnerExecutionUsage).values({
        commandId,
        runnerId,
        ownerUserId: "member",
        agent: "claude",
        role: "implementer",
        purpose: "work",
        startedAt,
      }),
    (q) =>
      q.orm.insert(q.t.runnerCommandAccount).values({
        commandId,
        workspaceId: "workspace",
        runnerId,
        agent: "claude",
        accountId: binding.accountId,
        bindingId: binding.id,
        named: 1,
        recordedAt: startedAt,
      }),
  );
  return db.transaction((q) =>
    createRunnerPlacement({ store: db, now: () => clock.now() }).finishedSteps(q, {
      commandId,
      runnerId,
      profile: { agent: "claude" },
      result: {
        executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        commandId,
        role: "implementer",
        stopReason: "error",
        timedOut: false,
        cancelled: false,
        agentExited: true,
        ...outcome,
      },
      finishedAt: clock.now(),
    }),
  );
}
const refused = { authRequired: true, errorMessage: "Invalid API key · Please run /login" };

async function read(cookie: string) {
  const response = await fetch(`${fixture.origin}/api/alerts`, { headers: { cookie } });
  const text = await response.text();
  expect(text).not.toContain("sk-");
  const body = JSON.parse(text) as { id: string }[];
  return response.ok
    ? body.filter(({ id }) => id.startsWith("workspace_key_failed"))
    : response.status;
}

const notices = () => read(fixture.adminCookie);
const holds = async () =>
  (await Promise.all(ITEMS.map((id) => getRunnerSetupHold(fixture.db, id)))).filter(Boolean).length;
const thoughts = async () =>
  (await listOutbox(fixture.db))
    .map((row) => row.payload as { kind?: string; body?: string })
    .filter(({ kind, body }) => kind === "thought" && body === WAIT_LINE).length;
const recheck = () =>
  recheckWorkspaceKeys({
    store: fixture.db,
    secretsDir,
    provider: agentProvider,
    now: () => clock.now(),
  });
async function settle() {
  await seed(fixture.db, (q) =>
    q.orm
      .update(q.t.runner)
      .set({ lastSeenAt: clock.now() })
      .where(eq(q.t.runner.status, "active")),
  );
  await paws.reconcileExecution();
  while ((await jobs.tick([JOB_KIND.runnerSetupCheck])) !== null);
}

test("three items failing on one key give one notice to each admin and none to requesters, until a new key", async () => {
  const { db } = fixture;
  clock.advance(MINUTE);
  for (const id of ITEMS)
    expect(await failTurn(id, refused)).toMatchObject({ workspaceKeyFailed: true });
  await settle();
  const notice = {
    id: "workspace_key_failed:claude",
    severity: "critical",
    title: "The workspace's Claude key was refused",
  };
  expect(await notices()).toMatchObject([notice]);
  expect(await read(fixture.cookie)).toBe(403);
  await putWorkspaceUser(db, { id: "late", linearUserId: "late", name: "Late", email: "l@x.test" });
  await syncWorkspaceMember(db, {
    workspaceId: "workspace",
    userId: "late",
    role: "admin",
    active: true,
    teamIds: [],
    now: Date.now(),
  });
  const late = await issueWorkspaceSession(db, {
    workspaceId: "workspace",
    userId: "late",
    now: Date.now(),
  });
  expect(await read(`${WORKSPACE_COOKIE}=${late.token}`)).toMatchObject([notice]);

  expect(await holds()).toBe(3);
  expect(await thoughts()).toBe(3);
  const phases = await db.run((q) =>
    currentPhasesForItemsSteps(q, ITEMS, clock.now(), {
      kind: "linear",
      workspaceId: "workspace",
    }),
  );
  for (const id of ITEMS)
    expect(phases.get(id)?.currentPhase).toMatchObject({ text: WAIT_LINE, kind: "waiting" });
  const questions = await db.run((q) =>
    q.all(q.orm.select().from(q.t.question).where(inArray(q.t.question.itemId, ITEMS))),
  );
  expect(questions).toEqual([]);

  clock.advance(MINUTE);
  expect((await saveKey("sk-new")).status).toBe(200);
  expect(await notices()).toEqual([]);
  // A turn that began with the replaced key says nothing about the new one.
  await failTurn("one", refused, clock.now() - 1);
  expect(await notices()).toEqual([]);
  await settle();
  expect(await holds()).toBe(0);
  expect(await thoughts()).toBe(3);
});

test("a refused key is checked again once every ten minutes and a pass lets the work go on", async () => {
  clock.advance(MINUTE);
  for (const id of ITEMS) await failTurn(id, refused);
  await settle();
  provider.calls.length = 0;
  accepted = fakeApiKeyProvider([]);
  clock.advance(9 * MINUTE);
  await recheck();
  expect(provider.calls).toHaveLength(0);
  clock.advance(MINUTE);
  await Promise.all([recheck(), recheck()]);
  expect(provider.calls).toHaveLength(1);
  accepted.setOffline(true);
  clock.advance(10 * MINUTE);
  await recheck();
  expect(await notices()).toHaveLength(1);
  accepted = fakeApiKeyProvider(["sk-old"]);
  await recheck();
  expect(provider.calls).toHaveLength(2);
  clock.advance(10 * MINUTE);
  await recheck();
  expect(await notices()).toEqual([]);
  await settle();
  expect(await holds()).toBe(0);
});

test("a used-up key gives the notice; an outage or a rate limit does not", async () => {
  clock.advance(MINUTE);
  const say = (errorMessage: string) => failTurn("one", { authRequired: false, errorMessage });
  await say("API Error: 529 overloaded_error");
  await say("API Error: 503 Service Unavailable");
  expect(await say("HTTP 429: rate limit exceeded")).toMatchObject({
    usageLimit: { resetsAt: null },
  });
  expect(await notices()).toEqual([]);
  await settle();
  expect(await thoughts()).toBe(0);

  expect(await say("Your credit balance is too low to access the API")).toEqual({
    retryable: true,
    workspaceKeyFailed: true,
  });
  expect(await notices()).toMatchObject([
    { title: "The workspace's Claude key has no credit left" },
  ]);
  clock.advance(20 * MINUTE);
  await recheck();
  expect(await notices()).toHaveLength(1);
  expect((await saveKey("sk-old")).status).toBe(200);
  expect(await notices()).toEqual([]);
});

test("a refused key that then runs out of credit keeps its notice when the recheck passes", async () => {
  clock.advance(MINUTE);
  await failTurn("one", refused);
  await failTurn("two", {
    authRequired: false,
    errorMessage: "Your credit balance is too low to access the API",
  });
  const usedUp = [{ title: "The workspace's Claude key has no credit left" }];
  expect(await notices()).toMatchObject(usedUp);
  clock.advance(11 * MINUTE);
  await recheck();
  expect(await notices()).toMatchObject(usedUp);
});
