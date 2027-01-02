import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { agentQuotaExhausted, readAlerts, sharedCheckFailures } from "../src/alerts";
import { codeHostCallsLow } from "../src/alerts/alerts";
import { FakeClock, JOB_KIND, type CloseoutHelpCause, type CloseoutStepState } from "../src/core";
import {
  enqueueJob,
  insertMetricMinutesSteps,
  saveCloseoutRecovery,
  setWorkspacePayerSteps,
  type Db,
  type Q,
} from "../src/db";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host/github";
import { createFakeCodeHost, type CodeHostPlugin } from "../src/plugins";
import { insertWorkItemSteps, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW as RUNNER_NOW, workspaceWithRunners } from "./runner-slot-fixture";
import { placeWork } from "./place-work";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 10, 26, 6, 0, 0);
let closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

async function store(): Promise<Db> {
  const opened = await tempStore();
  closers.push(opened.close);
  await withoutForeignKeys(opened.db);
  return opened.db;
}

async function ids(db: Db) {
  return (await readAlerts(db, NOW)).map((alert) => alert.id);
}

test("work_without_driver warns in the owning workspace after one quiet minute and clears when work resumes", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const { workspace, queue } = await workspaceWithRunners(db);
  const clock = new FakeClock(RUNNER_NOW);
  const host = createFakeCodeHost().plugin;
  const warnings = async (workspaceId = workspace.id) =>
    (await readAlerts(db, clock.now(), undefined, workspaceId, host)).filter(({ id }) =>
      id.startsWith("work_without_driver:"),
    );
  await queue("stuck");
  await queue("healthy");
  await enqueueJob(db, {
    queue: JOB_KIND.start,
    payload: { itemId: "healthy" },
    now: clock.now(),
    runAt: clock.now() + 10 * MINUTE,
  });
  clock.advance(MINUTE - 1);
  expect(await warnings()).toEqual([]);
  clock.advance(1);
  expect(await warnings()).toMatchObject([
    {
      id: "work_without_driver:stuck",
      severity: "warning",
      since: RUNNER_NOW,
      title: expect.stringContaining("stuck"),
    },
  ]);
  expect(await warnings("other")).toEqual([]);
  expect(
    (await readAlerts(db, clock.now(), undefined, workspace.id)).map(({ id }) => id),
  ).not.toContain("work_without_driver:stuck");
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values({
      itemId: "stuck",
      version: 1,
      at: clock.now(),
      fromState: "queued",
      toState: "queued",
      event: "progress",
    }),
  );
  clock.advance(MINUTE - 1);
  expect(await warnings()).toEqual([]);
  clock.advance(1);
  expect(await warnings()).toMatchObject([
    { id: "work_without_driver:stuck", since: RUNNER_NOW + MINUTE },
  ]);
  await enqueueJob(db, { queue: JOB_KIND.start, payload: { itemId: "stuck" }, now: clock.now() });
  clock.advance(MINUTE);
  expect(await warnings()).toEqual([]);
});

function requests(db: Db, route: string, status_class: string, counts: number[]) {
  return db.run((q) =>
    insertMetricMinutesSteps(
      q,
      counts.map((count, index) => ({
        minute: NOW - (index + 1) * MINUTE,
        name: "http.request",
        labels: { route, method: "POST", status_class },
        count,
        sum: count,
        max: 1,
        buckets: null,
        gauge: null,
      })),
    ),
  );
}

test("installation token 404s raise one critical alert per installation until the window expires", async () => {
  const db = await store();
  const rows = [
    { installation: "101", age: 2, count: 3 },
    { installation: "101", age: 8, count: 2 },
    { installation: "202", age: 4, count: 1 },
    { installation: "101", age: 11, count: 10 },
    { installation: "303", age: 12, count: 1 },
  ];
  await db.run((q) =>
    insertMetricMinutesSteps(
      q,
      rows.map(({ installation, age, count }) => ({
        minute: NOW - age * MINUTE,
        name: "code_host.connection_missing",
        labels: { connection: installation },
        count,
        sum: count,
        max: 1,
        buckets: null,
        gauge: null,
      })),
    ),
  );
  const missing = async (now: number, host?: CodeHostPlugin) =>
    (await readAlerts(db, now, undefined, undefined, host)).filter(({ id }) =>
      id.startsWith("code_host_connection_missing:"),
    );
  const gitHub = createGitHubCodeHost();
  const detail =
    "Every GitHub call for this workspace fails with 404. Install the GitHub App again, or connect it again on the plugin's page.";
  expect(await missing(NOW, gitHub)).toEqual([
    {
      plugin: "code-host:github",
      id: "code_host_connection_missing:202",
      severity: "critical",
      title: "The GitHub App installation 202 no longer exists",
      detail,
      since: NOW - 4 * MINUTE,
      count: 1,
    },
    {
      plugin: "code-host:github",
      id: "code_host_connection_missing:101",
      severity: "critical",
      title: "The GitHub App installation 101 no longer exists",
      detail,
      since: NOW - 8 * MINUTE,
      count: 5,
    },
  ]);
  expect(await missing(NOW + 8 * MINUTE + 1, gitHub)).toEqual([]);
  expect((await missing(NOW, createFakeCodeHost().plugin))[0]).toMatchObject({
    title: "Example Host doesn't know the account 202 any more",
    detail: "Connect Example Host again.",
    plugin: "code-host:fake-host",
  });
  expect(await missing(NOW)).toEqual([]);
});

function failedJob(db: Db, itemId: string, attempts: number, lastError: string) {
  return seed(db, (q) =>
    q.orm.insert(q.t.job).values({
      queue: "item.run",
      payload: { itemId },
      runAt: NOW - 30 * MINUTE,
      status: "dead",
      attempts,
      lastError,
      createdAt: NOW - 60 * MINUTE,
      finishedAt: NOW - 5 * MINUTE,
    }),
  );
}

async function testTimeout(db: Db, id: string, finishedAt: number) {
  await db.run(function* (q: Q) {
    yield* q.exec(
      q.orm.insert(q.t.closeoutProgress).values({
        id,
        itemId: "item-a",
        taskId: "task",
        base: "main",
        head: "abc",
        policyDigest: "digest",
        startedAt: finishedAt - 30 * MINUTE,
        updatedAt: finishedAt,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.closeoutStep).values({
        progressId: id,
        stepId: "test",
        kind: "command",
        state: "failed",
        command: "bun test",
        attempt: 1,
        ordinal: 0,
        startedAt: finishedAt - 30 * MINUTE,
        finishedAt,
        timedOut: 1,
      }),
    );
  });
}

function deadOutbox(db: Db, key: string, createdAt: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.outbox).values({
      target: "linear",
      op: "plan",
      idempotencyKey: key,
      payload: {},
      status: "dead",
      error: "Invalid plan",
      createdAt,
    }),
  );
}

async function idleRunners(db: Db, count: number, queuedAt: number) {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values(
        Array.from({ length: count }, (_, index) => ({
          id: `runner-${index + 1}`,
          workspaceId: "ws-1",
          ownerUserId: "user-1",
          name: `Runner ${index + 1}`,
          status: "active" as const,
          createdAt: NOW - 24 * 60 * MINUTE,
          lastSeenAt: NOW - 1_000,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        itemId: "item-a",
        version: 1,
        at: queuedAt,
        fromState: "queued",
        toState: "running",
        event: "started",
      }),
  );
}

test("runner_http_4xx fires at 30 4xx answers on one runner route in 10 minutes", async () => {
  const db = await store();
  await requests(db, "/v1/heartbeat", "4xx", [10, 10, 10]);
  await requests(db, "/v1/commands", "4xx", [29]);
  await requests(db, "/v1/events", "2xx", [500]);
  await requests(db, "/api/issues", "4xx", [500]);
  const alerts = await readAlerts(db, NOW);
  expect(alerts.map((alert) => alert.id)).toEqual(["runner_http_4xx:/v1/heartbeat"]);
  expect(alerts[0]).toMatchObject({ severity: "critical", count: 30, since: NOW - 3 * MINUTE });
  expect(alerts[0]!.title).toContain("/v1/heartbeat");
});

test("runner_http_4xx ignores answers older than 10 minutes", async () => {
  const db = await store();
  await requests(db, "/v1/heartbeat", "4xx", [...Array(10).fill(0), 100]);
  expect(await ids(db)).toEqual([]);
});

test("repeated_failure fires when an item's last 5 attempts failed with one error", async () => {
  const db = await store();
  await failedJob(db, "item-a", 5, "pull request already exists but could not be read");
  await failedJob(db, "item-b", 4, "Commit attribution rejected");
  const alerts = await readAlerts(db, NOW);
  expect(alerts.map((alert) => alert.id)).toEqual(["repeated_failure:item-a"]);
  expect(alerts[0]).toMatchObject({
    severity: "critical",
    count: 5,
    detail: "pull request already exists but could not be read",
  });
});

test("repeated_failure stays quiet when the errors differ", async () => {
  const db = await store();
  await failedJob(db, "item-a", 3, "first error");
  await failedJob(db, "item-a", 3, "second error");
  expect(await ids(db)).toEqual([]);
});

test("test_timeouts fires on 3 timed-out test steps in 2 hours, not on 2", async () => {
  const db = await store();
  await testTimeout(db, "p1", NOW - 10 * MINUTE);
  await testTimeout(db, "p2", NOW - 60 * MINUTE);
  await testTimeout(db, "p3", NOW - 3 * 60 * MINUTE);
  expect(await ids(db)).toEqual([]);
  await testTimeout(db, "p4", NOW - 100 * MINUTE);
  const alerts = await readAlerts(db, NOW);
  expect(alerts).toEqual([
    expect.objectContaining({ id: "test_timeouts", severity: "warning", count: 3 }),
  ]);
});

test("dead_outbox names the op and the error of a row that died in the last hour", async () => {
  const db = await store();
  await deadOutbox(db, "old", NOW - 61 * MINUTE);
  expect(await ids(db)).toEqual([]);
  await deadOutbox(db, "new", NOW - 5 * MINUTE);
  const alerts = await readAlerts(db, NOW);
  expect(alerts).toEqual([
    expect.objectContaining({ severity: "warning", detail: "Invalid plan", count: 1 }),
  ]);
  expect(alerts[0]!.title).toContain("plan");
});

test("free slots in a quiet workspace need no alert", async () => {
  const db = await store();
  await idleRunners(db, 2, NOW - 31 * MINUTE);
  expect(await readAlerts(db, NOW)).toEqual([]);
});

test("alerts are listed newest first", async () => {
  const db = await store();
  await deadOutbox(db, "new", NOW - 5 * MINUTE);
  await requests(db, "/v1/heartbeat", "4xx", [0, 0, 0, 0, 0, 0, 0, 40]);
  const alerts = await readAlerts(db, NOW);
  expect(alerts.map((alert) => alert.since)).toEqual([NOW - 5 * MINUTE, NOW - 8 * MINUTE]);
});

const BUDGET_TEST = { file: "test/linear-lifecycle-budget.test.ts", name: "spends the budget" };
const SHARED_ID = `shared_check_failure:${BUDGET_TEST.file}:${BUDGET_TEST.name}`;

function failure(identifier: string, minutesAgo: number, extra: Record<string, unknown> = {}) {
  return {
    identifier,
    base: "base-1",
    at: NOW - minutesAgo * MINUTE,
    failedTests: [BUDGET_TEST],
    output: "",
    changedPaths: ["src/loop/budget.ts"],
    ...extra,
  };
}

test("shared_check_failure fires once when two items fail the same unchanged test within 24 hours", () => {
  const alerts = sharedCheckFailures([failure("PAS-2717", 90), failure("PAS-2646", 30)], [], NOW);
  expect(alerts).toEqual([
    expect.objectContaining({
      id: SHARED_ID,
      severity: "warning",
      title: `\`${BUDGET_TEST.file}\` "spends the budget" failed Closeout for PAS-2646 and PAS-2717, which didn't change it`,
      count: 2,
      since: NOW - 90 * MINUTE,
    }),
  ]);
  const stale = [failure("PAS-2717", 25 * 60), failure("PAS-2646", 30)];
  expect(sharedCheckFailures(stale, [], NOW)).toEqual([]);
});

test("shared_check_failure needs two items and skips an item that changed the test file", () => {
  const one = [failure("PAS-2717", 90), failure("PAS-2717", 30)];
  expect(sharedCheckFailures(one, [], NOW)).toEqual([]);
  const changed = failure("PAS-2646", 30, { changedPaths: [BUDGET_TEST.file] });
  expect(sharedCheckFailures([failure("PAS-2717", 90), changed], [], NOW)).toEqual([]);
});

test("shared_check_failure clears after a later pass on a newer base", () => {
  const rows = [failure("PAS-2717", 90), failure("PAS-2646", 30)];
  const pass = (base: string, ago: number) => ({
    file: BUDGET_TEST.file,
    base,
    at: NOW - ago * MINUTE,
  });
  expect(sharedCheckFailures(rows, [pass("base-2", 10)], NOW)).toEqual([]);
  expect(sharedCheckFailures(rows, [pass("base-1", 10), pass("base-2", 60)], NOW)).toHaveLength(1);
});

test("shared_check_failure reads proof FAIL lines as the scenario file and lists at most 5 items", () => {
  const proof = (identifier: string, minutesAgo: number) =>
    failure(identifier, minutesAgo, {
      failedTests: [],
      output:
        "PASS other (/tmp/x)\nFAIL candidate-ref-restoration: the scenario stopped before its result\nFAIL agent-interrupted\n",
    });
  const rows = [1, 2, 3, 4, 5, 6, 7].map((n) => proof(`PAS-260${n}`, n));
  expect(sharedCheckFailures(rows, [], NOW).map((alert) => alert.title)).toEqual([
    "`test/proofs/candidate-ref-restoration.ts` failed Closeout for PAS-2601, PAS-2602, PAS-2603, PAS-2604, PAS-2605 and 2 more, which didn't change it",
  ]);
});

type Step = { state: CloseoutStepState; failedTests?: unknown; stdout?: string };

async function closeoutRun(db: Db, id: string, base: string, ago: number, step: Step) {
  const at = NOW - ago * MINUTE;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItem).values({
        id,
        delegationId: "delegation",
        linearIssueId: id,
        linearIdentifier: id.toUpperCase(),
        title: id,
        state: "verifying",
        branchName: `paws/${id}`,
        position: 0,
        createdAt: at,
      }),
    (q) =>
      q.orm.insert(q.t.closeoutProgress).values({
        id,
        itemId: id,
        taskId: id,
        base,
        head: `head-${id}`,
        policyDigest: "digest",
        startedAt: at,
        updatedAt: at,
      }),
    (q) =>
      q.orm.insert(q.t.closeoutStep).values({
        progressId: id,
        stepId: "test",
        kind: "command",
        command: "bun test",
        attempt: 1,
        ordinal: 0,
        finishedAt: at,
        ...step,
      }),
  );
}

test("readAlerts raises shared_check_failure from stored steps until a fix merges or a newer base passes", async () => {
  const db = await store();
  const failedTests = { total: 1, shown: [{ ...BUDGET_TEST, message: "boom", kind: "failed" }] };
  await closeoutRun(db, "pas-2717", "base-1", 90, { state: "failed", failedTests });
  await closeoutRun(db, "pas-2646", "base-1", 30, { state: "failed", failedTests });
  expect(await ids(db)).toEqual([SHARED_ID]);
  const merged = (itemId: string, ago: number, changedPaths: string[]) =>
    seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.candidateRisk)
          .values({ itemId, headSha: "h", changedPaths, recordedAt: 0 }),
      (q) =>
        q.orm.insert(q.t.remoteMergeFact).values({
          itemId,
          repositoryOwner: "acme",
          repositoryName: "app",
          pullNumber: 1,
          confirmedAt: NOW - ago * MINUTE,
        }),
    );
  await merged("pas-2800", 20, ["src/loop/budget.ts"]);
  await merged("pas-2801", 60, [BUDGET_TEST.file]);
  expect(await ids(db)).toEqual([SHARED_ID]);
  await merged("pas-2802", 20, [BUDGET_TEST.file]);
  expect(await ids(db)).toEqual([]);
  await db.run((q) => q.exec(q.orm.delete(q.t.remoteMergeFact)));
  expect(await ids(db)).toEqual([SHARED_ID]);
  await closeoutRun(db, "pas-2730", "base-2", 10, {
    state: "passed",
    stdout: `${BUDGET_TEST.file}:\n(pass) spends the budget`,
  });
  expect(await ids(db)).toEqual([]);
});

const RESET = Date.UTC(2026, 11, 1, 20, 20);
const WAIT = { kind: "quota" as const, agent: "codex", text: "Codex usage limit reached" };
const quota = (resetsAt: number | null, paused: string[], queued: string[] = []) => ({
  accounts: [
    {
      agent: "codex",
      agentLabel: "Codex",
      accountId: "acct-1",
      label: "Team",
      resetsAt,
      since: NOW,
    },
  ],
  paused: paused.map((identifier) => ({ agent: "codex", identifier })),
  queued: queued.map((identifier) => ({ identifier, waitingFor: WAIT })),
});
const FREE = "Paws continues on its own as soon as the quota is free again.";

test("agent_quota_exhausted counts the paused items and turns critical a day before the reset", () => {
  const [two] = agentQuotaExhausted(quota(NOW + 60 * MINUTE, ["PAS-2", "PAS-1"]), NOW);
  expect([two?.id, two?.severity, two?.count, two?.title, two?.detail]).toEqual([
    "agent_quota_exhausted:codex:acct-1",
    "warning",
    2,
    "Codex usage limit reached until Thu 26 Nov 07:00 UTC, 2 issues waiting: PAS-1, PAS-2",
    FREE,
  ]);
  const [seven] = agentQuotaExhausted(quota(RESET, ["A", "B", "C", "D"], ["E", "F", "G"]), NOW);
  expect([seven?.severity, seven?.title]).toEqual([
    "critical",
    "Codex usage limit reached until Tue 1 Dec 20:20 UTC, 7 issues waiting: A, B, C, D, E and 2 more",
  ]);
  expect(agentQuotaExhausted({ ...quota(RESET, []), accounts: [] }, NOW)).toEqual([]);
  const accounts = quota(RESET, []).accounts.map((account) => ({
    ...account,
    agent: "opencode",
    agentLabel: "OpenCode",
  }));
  expect(agentQuotaExhausted({ ...quota(RESET, []), accounts }, NOW)[0]?.title).toStartWith(
    "OpenCode usage limit reached",
  );
});

test("a workspace key cannot mask an exhausted quota", async () => {
  const db = await store();
  const scope = { workspaceId: "ws-1", agent: "codex", createdAt: 0, updatedAt: NOW };
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "owner", linearUserId: "owner", name: "Ada", email: "ada@test.invalid" }),
    (q) =>
      q.orm.insert(q.t.agentAccount).values([
        { ...scope, id: "member", ownerUserId: "owner", label: "member" },
        {
          ...scope,
          id: "workspace",
          ownerUserId: null,
          auth: "api_key",
          signInMethod: "openai",
          label: "OpenAI",
        },
      ]),
    (q) =>
      q.orm.insert(q.t.agentAccountHealth).values({
        ...scope,
        kind: "quota",
        scope: "account",
        scopeId: "member",
        state: "exhausted",
        source: "result",
        sourceId: "s",
        observedAt: NOW,
        resetsAt: NOW + MINUTE,
      }),
  );
  const critical = async () =>
    (await readAlerts(db, NOW, undefined, scope.workspaceId)).find(
      ({ id }) => id === "agent_quota_stops:codex",
    );
  expect(await critical()).toMatchObject({
    severity: "critical",
    detail: expect.stringContaining("Codex · Ada"),
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.agentAccount).values({
      ...scope,
      id: "second",
      ownerUserId: "second-owner",
      label: "second",
    }),
  );
  expect(await critical()).toBeUndefined();

  await db.transaction((q) =>
    setWorkspacePayerSteps(q, {
      workspaceId: "ws-1",
      userId: "owner",
      payer: "workspace",
      now: NOW,
    }),
  );
  await seed(db, (q) => q.orm.update(q.t.agentAccountHealth).set({ scopeId: "workspace" }));
  expect(await critical()).toMatchObject({
    severity: "critical",
    detail: expect.stringContaining("Codex · Workspace · OpenAI"),
  });
});

test("readAlerts raises agent_quota_exhausted until the account's quota row clears", async () => {
  const db = await store();
  const scope = { workspaceId: "ws-1", agent: "codex", createdAt: 0, updatedAt: NOW };
  const health = { kind: "quota", scope: "account", scopeId: "acct-1", source: "result" } as const;
  const pause = { runId: "run-1", itemId: "PAS-1", agent: "codex", resumeAt: 0, pausedAt: NOW };
  await db.run((q) => insertWorkItemSteps(q, "PAS-1"));
  await seed(
    db,
    (q) => q.orm.insert(q.t.agentAccount).values({ ...scope, id: "acct-1", label: "acct-1" }),
    (q) =>
      q.orm
        .insert(q.t.agentAccountHealth)
        .values({ ...scope, ...health, state: "exhausted", sourceId: "s", observedAt: NOW }),
    (q) => q.orm.insert(q.t.usagePause).values(pause),
  );
  await placeWork(db, "PAS-1", "paused", { currentRunId: "run-1" });
  expect((await readAlerts(db, NOW)).map((alert) => [alert.id, alert.count])).toEqual([
    ["agent_quota_exhausted:codex:acct-1", 1],
  ]);
  await seed(db, (q) => q.orm.update(q.t.agentAccountHealth).set({ state: "ok" }));
  expect(await ids(db)).toEqual([]);
});

const PREPARATION =
  "Agent preparation failed after 3 retries.\nimplementer preparation failed: claude (default model) did not report a concrete session model";

type Stop =
  | "fail"
  | "closed"
  | "stopped"
  | "budget"
  | "closeout-help"
  | "time-limit"
  | "runner-wait";

async function preparationFailure(db: Db, id: string, at: number, how: Stop) {
  const [runId, shared] = [`run-${id}`, { workspaceId: "ws-1", runnerId: "runner-1" }];
  const snapshot = { profiles: { implementer: { agent: "claude", model: null } } };
  const lease = { generation: 1, runnerFence: 0, leaseUntil: at };
  await db.run((q) => insertWorkItemSteps(q, id));
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ currentRunId: `next-${id}` })
        .where(eq(q.t.workItem.id, id)),
    (q) =>
      q.orm.insert(q.t.run).values(
        [runId, `next-${id}`].map((run, i) => ({
          ...({
            id: run,
            itemId: id,
            kind: "implement",
            agent: "claude",
            status: "ended",
          } as const),
          ...{ createdAt: at - MINUTE + i * 2 * MINUTE, updatedAt: at },
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.itemPullRequest)
        .values({ itemId: id, pullNumber: 1, openedAt: 0, openFindingsLine: `Findings: ${id}.` }),
    (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        ...{ itemId: id, version: 1, at, fromState: "running", toState: "failed" },
        ...(how === "stopped" ? { event: "answer_stopped" } : { event: "run_failed" }),
        reason: "run_error",
      }),
    (q) => q.orm.insert(q.t.runProfile).values({ runId, snapshot, updatedAt: at }),
    (q) => q.orm.insert(q.t.runnerWork).values({ ...shared, ...lease, runId, commandId: id }),
    (q) =>
      q.orm.insert(q.t.runnerCommandAccount).values({
        ...{ ...shared, commandId: id, agent: "claude", accountId: "acct-1" },
        ...{ bindingId: "binding-1", named: 1, recordedAt: at },
      }),
    (q) =>
      how === "fail" || how === "closed" || how === "stopped"
        ? q.orm.insert(q.t.outbox).values({
            ...{
              target: "linear",
              op: "activity",
              payload:
                how === "fail"
                  ? { body: PREPARATION }
                  : { body: `Zzyzx ${id}.\n\n${PREPARATION}`, failure: PREPARATION },
            },
            ...{ idempotencyKey: `${how === "fail" ? "fail" : "closed"}:${id}:3`, createdAt: at },
            about: how === "fail" ? "failed" : "closed",
          })
        : q.orm.insert(q.t.question).values({
            ...{ id, itemId: id, runId, sessionId: id, body: PREPARATION, status: "open" },
            ...(how === "budget"
              ? { kind: "closeout-help", reason: "budget_spent" }
              : { kind: how }),
            createdAt: at,
          }),
  );
}

async function sharedCauses(db: Db, now: number) {
  return (await readAlerts(db, now)).filter((alert) => alert.id.startsWith("shared_failure"));
}

test("shared_failure_cause raises one alert for three items with one preparation error", async () => {
  const db = await store();
  const runner = { id: "runner-1", ownerUserId: "u", name: "Astra", status: "active" } as const;
  const account = { id: "acct-1", agent: "claude", label: "acct-1", updatedAt: 0 };
  const at = { workspaceId: "ws-1", createdAt: 0 };
  await seed(
    db,
    (q) => q.orm.insert(q.t.runner).values({ ...at, ...runner }),
    (q) => q.orm.insert(q.t.agentAccount).values({ ...at, ...account }),
  );
  await preparationFailure(db, "PAS-1", NOW - 9 * MINUTE, "closeout-help");
  expect(await sharedCauses(db, NOW)).toEqual([]);
  await preparationFailure(db, "PAS-4", NOW - 8 * MINUTE, "stopped");
  await preparationFailure(db, "PAS-5", NOW - 7 * MINUTE, "time-limit");
  await preparationFailure(db, "PAS-6", NOW - 6 * MINUTE, "budget");
  expect(await sharedCauses(db, NOW)).toEqual([]);
  await preparationFailure(db, "PAS-2", NOW - 5 * MINUTE, "closed");
  await preparationFailure(db, "PAS-3", NOW - MINUTE, "runner-wait");
  const alerts = await sharedCauses(db, NOW);
  expect(alerts).toMatchObject([{ severity: "warning", count: 3, since: NOW - 9 * MINUTE }]);
  expect(alerts[0]!.title).toBe("One error failed or stopped 3 items: PAS-1, PAS-2, PAS-3");
  expect(alerts[0]!.detail).toBe(
    "Agent preparation failed after # retries. implementer preparation failed: claude (default model) did not report a concrete session model. They share agent account Claude · Workspace, profile claude, runner Astra.",
  );
  expect(await sharedCauses(db, NOW + 29 * MINUTE)).toEqual([]);
});

test("shared_failure_cause counts a failed preparation with a spent budget for its cause, not its words", async () => {
  const db = await store();
  const asked = async (id: string, minutes: number, cause: CloseoutHelpCause | null) => {
    await preparationFailure(db, id, NOW - minutes * MINUTE, "budget");
    await saveCloseoutRecovery(db, {
      ...{ questionId: id, taskId: id, itemId: id, base: "", head: "", policyDigest: "" },
      ...{ failedChecks: [], retryBaseline: [], summary: cause ? "Zzyzx" : PREPARATION, cause },
      causeCommit: cause === "branch_rewritten" ? "b".repeat(40) : null,
    });
  };
  await asked("PAS-1", 5, null);
  await asked("PAS-2", 4, "host_unreachable");
  await asked("PAS-3", 3, "no_session_model");
  await asked("PAS-4", 2, "preparation_failed");
  await asked("PAS-5", 1, "branch_rewritten");
  expect((await sharedCauses(db, NOW)).map(({ title }) => title)).toEqual([
    "One error failed or stopped 2 items: PAS-4, PAS-5",
  ]);
});

test("shared_failure_cause stays while the error recurs for more than a day", async () => {
  const db = await store();
  await preparationFailure(db, "PAS-1", NOW - 25 * 60 * MINUTE, "fail");
  await preparationFailure(db, "PAS-2", NOW - 25 * 60 * MINUTE, "fail");
  const ask = (i: number) => (q: Q) =>
    q.orm.insert(q.t.question).values({
      ...{ id: `q-${i}`, itemId: "PAS-1", sessionId: `q-${i}`, kind: "runner-wait" },
      ...{ body: PREPARATION, status: "answered", createdAt: NOW - i * 25 * MINUTE },
    });
  await seed(db, ...Array.from({ length: 60 }, (_, i) => ask(i)));
  expect(await sharedCauses(db, NOW)).toMatchObject([{ count: 2, since: NOW - 25 * 60 * MINUTE }]);
});

test("code_host_budget_low names the top three callers of the last hour", () => {
  const minute = Date.UTC(2026, 10, 29, 6, 40);
  const row = (name: string, labels: Record<string, string>, count: number, gauge?: number) => ({
    ...{ minute, name, count, sum: count, max: count, buckets: null, gauge: gauge ?? null },
    labels: { connection: "171413222", resource: "core", ...labels },
  });
  const calls = { checks: 2100, merge: 600, "ci-recheck": 400, release: 20 };
  const budget = (remaining: number, reset = Date.UTC(2026, 10, 29, 7, 0)) => [
    ...Object.entries({ remaining, limit: 5000, reset }).map(([name, gauge]) =>
      row(`code_host.rate_${name}`, {}, 1, gauge),
    ),
    ...Object.entries(calls).map(([caller, count]) => row("code_host.call", { caller }, count)),
    row("code_host.call", { caller: "merge", status_class: "4xx" }, 300),
    row("code_host.call", { caller: "pulls", resource: "graphql" }, 9000),
  ];
  const host = createGitHubCodeHost();
  expect(codeHostCallsLow(host, budget(312), minute)).toEqual([
    {
      id: "code_host_budget_low:171413222:core",
      plugin: "code-host:github",
      severity: "warning",
      title:
        "GitHub core budget for installation 171413222 is at 312 of 5000 until Sun 29 Nov 07:00 UTC",
      detail: "Top GitHub callers in the last hour: checks (2100), merge (900), ci-recheck (400).",
      since: minute,
      count: 312,
    },
  ]);
  expect(codeHostCallsLow(host, budget(0), minute)[0]?.severity).toBe("critical");
  expect(codeHostCallsLow(createFakeCodeHost().plugin, budget(312), minute)).toMatchObject([
    {
      title: "Example Host allows 312 of 5000 more core calls for 171413222",
      detail: "Work goes on more slowly.",
      plugin: "code-host:fake-host",
    },
  ]);
  expect(codeHostCallsLow(host, budget(500), minute)).toEqual([]);
  expect(codeHostCallsLow(host, budget(312, minute), minute)).toEqual([]);
});
