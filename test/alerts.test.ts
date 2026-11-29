import { eq } from "drizzle-orm";
import { afterEach, expect, test } from "bun:test";
import {
  agentQuotaExhausted,
  orphanedBlockers,
  readAlerts,
  sharedCheckFailures,
} from "../src/alerts";
import {
  insertInboxEvent,
  heldPinRunnerId,
  insertMetricMinutesSteps,
  saveItemHolds,
  type Db,
  type Q,
} from "../src/db";
import { insertWorkItemSteps, seed, withoutForeignKeys } from "./pglite-fixtures";
import { insertRunnerSteps } from "./runner-dialect-seed";
import { tempStore } from "./pglite";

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

async function idleRunner(db: Db, capacity: number, queuedAt: number) {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner-1",
        workspaceId: "ws-1",
        ownerUserId: "user-1",
        name: "Runner",
        status: "active",
        createdAt: NOW - 24 * 60 * MINUTE,
        lastSeenAt: NOW - 1_000,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "runner-1", capacity }),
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

test("idle_capacity fires on 2 free slots and no queued item for 30 minutes", async () => {
  const db = await store();
  await idleRunner(db, 2, NOW - 31 * MINUTE);
  expect(await readAlerts(db, NOW)).toEqual([
    expect.objectContaining({ id: "idle_capacity", severity: "info", count: 2 }),
  ]);
});

test("idle_capacity stays quiet with one free slot or a recent queue", async () => {
  const one = await store();
  await idleRunner(one, 1, NOW - 31 * MINUTE);
  expect(await ids(one)).toEqual([]);
  const recent = await store();
  await idleRunner(recent, 2, NOW - 29 * MINUTE);
  expect(await ids(recent)).toEqual([]);
});

test("alerts are listed newest first", async () => {
  const db = await store();
  await deadOutbox(db, "new", NOW - 5 * MINUTE);
  await requests(db, "/v1/heartbeat", "4xx", [0, 0, 0, 0, 0, 0, 0, 40]);
  const alerts = await readAlerts(db, NOW);
  expect(alerts.map((alert) => alert.since)).toEqual([NOW - 5 * MINUTE, NOW - 8 * MINUTE]);
});

function inbox(db: Db, key: string, receivedAt: number) {
  return insertInboxEvent(db, {
    dedupeKey: key,
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: key,
    issueId: null,
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: receivedAt,
    payload: "{}",
    receivedAt,
  });
}

test("intake_backlog warns after 10 minutes of unhandled intake and turns critical at 30", async () => {
  const db = await store();
  await inbox(db, "s1", NOW - 10 * MINUTE);
  await inbox(db, "s2", NOW - MINUTE);
  expect(await ids(db)).toEqual([]);
  await inbox(db, "s0", NOW - 10 * MINUTE - 1);
  expect(await readAlerts(db, NOW)).toEqual([
    expect.objectContaining({ id: "intake_backlog", severity: "warning", count: 3 }),
  ]);
  await inbox(db, "s3", NOW - 30 * MINUTE);
  expect(await readAlerts(db, NOW)).toEqual([
    expect.objectContaining({ id: "intake_backlog", severity: "critical", count: 4 }),
  ]);
});

const CANCELLED_AT = Date.UTC(2026, 10, 26, 4, 56, 0);

function orphan(blocked: string, heldMinutes: number) {
  return {
    blocker: "PAS-2609",
    state: "cancelled",
    endedAt: CANCELLED_AT,
    blocked,
    heldSince: NOW - heldMinutes * MINUTE,
  };
}

test("orphaned_blocker fires after 30 minutes held by a blocker whose latest item is cancelled", () => {
  expect(orphanedBlockers([orphan("PAS-2610", 31)], NOW)).toEqual([
    expect.objectContaining({
      id: "orphaned_blocker:PAS-2609",
      severity: "warning",
      title: "PAS-2609 has no live Paws item (cancelled 04:56) and blocks PAS-2610",
      count: 1,
    }),
  ]);
  expect(orphanedBlockers([orphan("PAS-2610", 29)], NOW)).toEqual([]);
});

test("orphaned_blocker sends one alert per blocker and lists at most 5 blocked items", () => {
  const two = orphanedBlockers([orphan("PAS-2610", 40), orphan("PAS-2611", 35)], NOW);
  expect(two.map((alert) => alert.title)).toEqual([
    "PAS-2609 has no live Paws item (cancelled 04:56) and blocks PAS-2610, PAS-2611",
  ]);
  const seven = orphanedBlockers(
    [1, 2, 3, 4, 5, 6, 7].map((n) => orphan(`PAS-270${n}`, 40)),
    NOW,
  );
  expect(seven[0]!.title).toEndWith("PAS-2704, PAS-2705 and 2 more");
});

async function blockedBy(db: Db, blockerState: string) {
  const item = (id: string, issue: string, state: string, createdAt: number) =>
    seed(db, (q) =>
      q.orm.insert(q.t.workItem).values({
        id,
        delegationId: "delegation",
        linearIssueId: issue,
        linearIdentifier: issue.toUpperCase(),
        title: issue,
        state,
        branchName: `paws/${id}`,
        position: 0,
        createdAt,
      }),
    );
  await item("item-old", "pas-2609", "cancelled", NOW - 300 * MINUTE);
  await item("item-new", "pas-2609", blockerState, NOW - 200 * MINUTE);
  await item("item-held", "pas-2610", "queued", NOW - 100 * MINUTE);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        itemId: "item-new",
        version: 1,
        at: CANCELLED_AT,
        fromState: "running",
        toState: blockerState,
        event: "cancelled",
      }),
    (q) =>
      q.orm
        .insert(q.t.taskBlock)
        .values({ blockerLinearIssueId: "pas-2609", blockedLinearIssueId: "pas-2610" }),
    (q) =>
      q.orm
        .insert(q.t.itemHold)
        .values({ itemId: "item-held", reason: "blocked", blockers: ["PAS-2609"] }),
  );
}

test("readAlerts raises orphaned_blocker only while the blocker's latest item is not open", async () => {
  for (const [state, expected] of [
    ["cancelled", ["orphaned_blocker:PAS-2609"]],
    ["running", []],
  ]) {
    const db = await store();
    await blockedBy(db, state as string);
    expect(await ids(db)).toEqual(expected as string[]);
  }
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
      title: `\`${BUDGET_TEST.file}\` "spends the budget" fails Closeout for PAS-2646 and PAS-2717: likely broken on main, fix it in its own issue`,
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
    "`test/proofs/candidate-ref-restoration.ts` fails Closeout for PAS-2601, PAS-2602, PAS-2603, PAS-2604, PAS-2605 and 2 more: likely broken on main, fix it in its own issue",
  ]);
});

type Step = { state: string; failedTests?: unknown; stdout?: string };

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
        state: "running",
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

test("readAlerts raises shared_check_failure from stored steps until a newer base passes", async () => {
  const db = await store();
  const failedTests = { total: 1, shown: [{ ...BUDGET_TEST, message: "boom", kind: "failed" }] };
  await closeoutRun(db, "pas-2717", "base-1", 90, { state: "failed", failedTests });
  await closeoutRun(db, "pas-2646", "base-1", 30, { state: "failed", failedTests });
  expect(await ids(db)).toEqual([SHARED_ID]);
  await closeoutRun(db, "pas-2730", "base-2", 10, {
    state: "passed",
    stdout: `${BUDGET_TEST.file}:\n(pass) spends the budget`,
  });
  expect(await ids(db)).toEqual([]);
});

const RESET = Date.UTC(2026, 11, 1, 20, 20);
const WAIT = { kind: "quota" as const, text: "Waiting for quota: Team resets" };
const quota = (resetsAt: number | null, paused: string[], queued: string[] = []) => ({
  accounts: [{ agent: "codex", accountId: "acct-1", label: "Team", resetsAt, since: NOW }],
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
});

test("agent_quota_exhausted asks for a reviewer fallback only when the reviewer has none", () => {
  const detail = (agents: Parameters<typeof agentQuotaExhausted>[2]) =>
    agentQuotaExhausted(quota(RESET, ["PAS-1"]), NOW, agents)[0]!.detail;
  const codex = { agent: "codex" };
  expect(detail({ reviewer: codex })).toEqual(
    `${FREE} To keep reviews running meanwhile, set a reviewer fallback in Settings › Agents.`,
  );
  expect(detail({ reviewer: codex, reviewerFallback: { agent: "claude" } })).toEqual(FREE);
  expect(detail({ reviewer: { agent: "claude" } })).toEqual(FREE);
});

test("readAlerts raises agent_quota_exhausted until the account's quota row clears", async () => {
  const db = await store();
  const scope = { workspaceId: "ws-1", agent: "codex", createdAt: 0, updatedAt: NOW };
  const health = { kind: "quota", scope: "account", scopeId: "acct-1", source: "result" };
  const pause = { runId: "run-1", itemId: "PAS-1", agent: "codex", resumeAt: 0, pausedAt: NOW };
  await db.run((q) => insertWorkItemSteps(q, "PAS-1"));
  await seed(
    db,
    (q) => q.orm.insert(q.t.agentAccount).values({ ...scope, id: "acct-1", label: "Team" }),
    (q) =>
      q.orm
        .insert(q.t.agentAccountHealth)
        .values({ ...scope, ...health, state: "exhausted", sourceId: "s", observedAt: NOW }),
    (q) => q.orm.update(q.t.workItem).set({ currentRunId: "run-1" }),
    (q) => q.orm.insert(q.t.usagePause).values(pause),
  );
  expect((await readAlerts(db, NOW)).map((alert) => [alert.id, alert.count])).toEqual([
    ["agent_quota_exhausted:codex:acct-1", 1],
  ]);
  await seed(db, (q) => q.orm.update(q.t.agentAccountHealth).set({ state: "ok" }));
  expect(await ids(db)).toEqual([]);
});

async function pinnedBacklog(
  blocked: number,
  heldMinutes: number,
  pinnedMinutes = 60,
  chained = false,
) {
  const db = await store();
  const items = Array.from({ length: blocked + 1 }, (_, i) => `PAS-${i + 1}`);
  for (const id of items) await db.run((q) => insertWorkItemSteps(q, id));
  await db.run(function* (q) {
    yield* insertRunnerSteps(q, "runner-h");
    yield* q.exec(
      q.orm.update(q.t.runner).set({ name: "hetzner-01" }).where(eq(q.t.runner.id, "runner-h")),
    );
  });
  const front = {
    itemId: "PAS-1",
    reason: "slot" as const,
    blockers: ["No runner can take acme/app: hetzner-01: no free capacity"],
  };
  const followers = items.slice(1).map((itemId, index) => ({
    itemId,
    reason: "overlap" as const,
    blockers: [chained && index > 0 ? "PAS-2" : "PAS-1"],
    files: ["a.ts"],
  }));
  let pinned = false;
  let held = false;
  for (const [minutes, step] of [
    [pinnedMinutes, "pin"],
    [heldMinutes, "hold"],
  ].sort((a, b) => Number(b[0]) - Number(a[0]))) {
    if (step === "pin") pinned = true;
    else held = true;
    await saveItemHolds(
      db,
      [pinned ? { ...front, pinnedRunnerId: "runner-h" } : front, ...(held ? followers : [])],
      NOW - Number(minutes) * MINUTE,
    );
  }
  return (await readAlerts(db, NOW)).filter((alert) => alert.id.startsWith("runner_pinned"));
}

test("runner_pinned_backlog fires when work pinned to one runner holds 5 items for 30 minutes", async () => {
  expect(await pinnedBacklog(5, 31)).toEqual([
    {
      id: "runner_pinned_backlog:hetzner-01",
      severity: "warning",
      title: "Work pinned to hetzner-01 blocks 5 items behind PAS-1",
      detail:
        "PAS-1 waits for hetzner-01; 5 queued items have waited behind work pinned there for over 30 minutes.",
      since: NOW - 31 * MINUTE,
      count: 5,
    },
  ]);
  expect(await pinnedBacklog(4, 31)).toEqual([]);
  expect(await pinnedBacklog(5, 29)).toEqual([]);
  expect(await pinnedBacklog(5, 60, 10)).toEqual([]);
  expect((await pinnedBacklog(5, 60, 40))[0]?.since).toBe(NOW - 40 * MINUTE);
  expect((await pinnedBacklog(6, 31, 60, true))[0]?.title).toBe(
    "Work pinned to hetzner-01 blocks 6 items behind PAS-1",
  );
});

test("a slot hold records the runner the others were rejected for", () => {
  const runner = (id: string, rejection: string | null) => ({
    id,
    name: `${id}-name`,
    rejection,
    hostConfig: null,
  });
  const verdicts = (runners: ReturnType<typeof runner>[], pinnedRunnerId?: string) => ({
    repository: "acme/app",
    agent: "claude",
    runners,
    ...(pinnedRunnerId ? { pinnedRunnerId } : {}),
  });
  expect(heldPinRunnerId(null)).toBeUndefined();
  expect(heldPinRunnerId(verdicts([runner("a", null)], "a"))).toBe("a");
  expect(
    heldPinRunnerId(
      verdicts([
        runner("b", "run pinned to a-name"),
        runner("a", "not available for this placement"),
      ]),
    ),
  ).toBe("a");
  expect(heldPinRunnerId(verdicts([runner("a", "no free capacity")]))).toBeUndefined();
});
