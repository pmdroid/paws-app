import { expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  bindWorkItemRepository,
  endPolicyOutageSteps,
  insertQueuedItem,
  insertRun,
  recordRunnerHostStatus,
  recordPolicyOutageSteps,
  setCurrentRun,
} from "../db";
import { describePglite, describeSharedPglite, seed } from "../../test/pglite-fixtures";
import { NOW as RUNNER_NOW, workspaceWithRunners } from "../../test/runner-slot-fixture";
import { readAlerts } from "./alerts";
import { normalizeFailure } from "../core";
import { agentQuotaExhausted, mergeStalled, sharedCheckFailures } from "./alerts";
import { githubBudgetLow } from "./alerts";

test.each([
  { count: 0, pausedCount: 0 },
  { count: 1, pausedCount: 1 },
  { count: 3, pausedCount: 2 },
])("quota alert with $count waiting issues", ({ count, pausedCount }) => {
  const identifiers = Array.from({ length: count }, (_, i) => `PAS-${i + 1}`);
  const [alert] = agentQuotaExhausted(
    {
      accounts: [
        {
          agent: "claude",
          agentLabel: "Claude",
          accountId: "account",
          label: "Team",
          resetsAt: Date.UTC(2026, 10, 29, 3, 30),
          since: 0,
        },
      ],
      paused: identifiers
        .slice(0, pausedCount)
        .map((identifier) => ({ agent: "claude", identifier })),
      queued: [
        ...identifiers.slice(pausedCount).map((identifier) => ({
          identifier,
          waitingFor: {
            kind: "quota" as const,
            agent: "claude",
            text: "Claude usage limit reached",
          },
        })),
        {
          identifier: "PAS-4",
          waitingFor: { kind: "quota", agent: "codex", text: "Codex usage limit reached" },
        },
      ],
    },
    0,
  );
  expect(alert?.title).toBe(
    "Claude usage limit reached until Sun 29 Nov 03:30 UTC" +
      (count
        ? `, ${count} ${count === 1 ? "issue" : "issues"} waiting: ${identifiers.join(", ")}`
        : ""),
  );
  expect(alert?.detail).toBe(
    (count ? "" : "No issue waits for it yet. ") +
      "Paws continues on its own as soon as the quota is free again.",
  );
  if (count) expect(alert?.count).toBe(count);
  else expect(alert).not.toHaveProperty("count");
});

const MIN = 60_000;
const stalled = (lastMergeAt: number | null) => ({
  waiting: [
    { identifier: "PAS-1", since: 0, hold: "GitHub rate limit, resets 08:00 UTC" },
    { identifier: "PAS-2", since: 5 * MIN, hold: "GitHub rate limit, resets 08:00 UTC" },
  ],
  lastMergeAt,
  mainFailedChecks: ["test"],
});

test("merge stall warns after 50 minutes with count, age and cause", () => {
  expect(mergeStalled(stalled(null), 50 * MIN)).toEqual([
    {
      id: "merge_stalled",
      severity: "warning",
      title: "2 items ready to merge, none merged for 50 min",
      detail:
        "Main's latest CI failed: test. Most common hold: GitHub rate limit, resets 08:00 UTC (2 of 2).",
      since: 0,
      count: 2,
    },
  ]);
});

test("a merge clears the stall", () => {
  expect(mergeStalled(stalled(49 * MIN), 50 * MIN)).toEqual([]);
  expect(mergeStalled({ ...stalled(null), waiting: [] }, 50 * MIN)).toEqual([]);
});

test("merge stall turns critical after two hours", () => {
  const [alert] = mergeStalled({ ...stalled(null), mainFailedChecks: null }, 130 * MIN);
  expect(alert?.severity).toBe("critical");
  expect(alert?.title).toBe("2 items ready to merge, none merged for 2 h 10 min");
  expect(alert?.detail).toStartWith("No failed CI on main recorded since the last merge.");
});

test.each([
  [
    "Agent preparation failed after 3 retries.\nimplementer preparation failed: claude (claude-opus-4-5) did not report a concrete session model",
    "Agent preparation failed after 2 retries.\nimplementer preparation failed: claude (claude-opus-4-5) did not report a concrete session model",
    "Agent preparation failed after # retries. implementer preparation failed: claude (claude-opus-#-#) did not report a concrete session model",
  ],
  [
    "Stopped after 3 retries. Classifier answer for PAS-2861 at position 0: JSON Parse error: Unrecognized token '>'",
    "Stopped after 3 retries. Classifier answer for web-412 at position 12: JSON Parse error: Unrecognized token '>'",
    "Stopped after # retries. Classifier answer for <id> at position #: JSON Parse error: Unrecognized token '>'",
  ],
  [
    "tar: /var/lib/paws-runner/spool/01M8MB0HAT3V6FYKP6S98RBAHS/repo/src/index.ts: Cannot open: Function not implemented (ENOSYS) at 4f2a9c1e",
    "tar: ./work/01M8MC2QW7ZK3T9V5X1Y4B6N8D/repo/package.json: Cannot open: Function not implemented (ENOSYS) at 9b07d3e5a1c2",
    "tar: <path>: Cannot open: Function not implemented (ENOSYS) at <sha>",
  ],
])("normalizeFailure strips ids, SHAs, numbers and paths", (first, second, normalized) => {
  expect(normalizeFailure(first, "PAS-2861")).toBe(normalized);
  expect(normalizeFailure(second, "web-412")).toBe(normalized);
});

const NOW = Date.UTC(2026, 10, 29, 12);
const HOUR = 60 * 60_000;
const FILE = "test/loop.e2e.reviewers.test.ts";
const failed = (identifier: string, hoursAgo: number) => ({
  identifier,
  base: "base",
  at: NOW - hoursAgo * HOUR,
  failedTests: [{ file: FILE, name: "a merge waiting across a restart" }],
  output: "",
  changedPaths: ["src/loop/x.ts"],
});
const merged = (hoursAgo: number, paths = [FILE]) => ({ at: NOW - hoursAgo * HOUR, paths });

test("shared check failure names the test neutrally and says how to tell main from load", () => {
  const [alert] = sharedCheckFailures([failed("PAS-2740", 22), failed("PAS-2846", 3)], [], NOW);
  expect([alert?.title, alert?.detail]).toEqual([
    `\`${FILE}\` "a merge waiting across a restart" failed Closeout for PAS-2846 and PAS-2740, which didn't change it`,
    `\`${FILE}\` "a merge waiting across a restart" failed Closeout for 2 items in the last 24 hours. Check it on main: if it fails there, main is broken; if it passes, it is slow or flaky under load. Either way, fix it in its own issue.`,
  ]);
});

test("a merge that changed the test after its last failure clears the alert until it fails again", () => {
  const rows = [failed("PAS-2740", 22), failed("PAS-2846", 3)];
  const alerts = (merges: { at: number; paths: string[] }[], more = [] as typeof rows) =>
    sharedCheckFailures([...rows, ...more], [], NOW, merges).length;
  expect(alerts([])).toBe(1);
  expect(alerts([merged(2)])).toBe(0);
  expect(alerts([merged(4)])).toBe(1);
  expect(alerts([merged(2, ["src/loop/x.ts"])])).toBe(1);
  expect(alerts([merged(2)], [failed("PAS-2900", 1)])).toBe(1);
});

test("github_budget_low names the top three callers of the last hour", () => {
  const minute = Date.UTC(2026, 10, 29, 6, 40);
  const row = (name: string, labels: Record<string, string>, count: number, gauge?: number) => ({
    ...{ minute, name, count, sum: count, max: count, buckets: null, gauge: gauge ?? null },
    labels: { installation: "171413222", resource: "core", ...labels },
  });
  const calls = { checks: 2100, merge: 600, "ci-recheck": 400, release: 20 };
  const budget = (remaining: number, reset = Date.UTC(2026, 10, 29, 7, 0)) => [
    ...Object.entries({ remaining, limit: 5000, reset }).map(([name, gauge]) =>
      row(`github.rate_${name}`, {}, 1, gauge),
    ),
    ...Object.entries(calls).map(([caller, count]) => row("github.call", { caller }, count)),
    row("github.call", { caller: "merge", status_class: "4xx" }, 300),
    row("github.call", { caller: "pulls", resource: "graphql" }, 9000),
  ];
  expect(githubBudgetLow(budget(312), minute)).toEqual([
    {
      id: "github_budget_low:171413222:core",
      severity: "warning",
      title:
        "GitHub core budget for installation 171413222 is at 312 of 5000 until Sun 29 Nov 07:00 UTC",
      detail: "Top GitHub callers in the last hour: checks (2100), merge (900), ci-recheck (400).",
      since: minute,
      count: 312,
    },
  ]);
  expect(githubBudgetLow(budget(0), minute)[0]?.severity).toBe("critical");
  expect(githubBudgetLow(budget(500), minute)).toEqual([]);
  expect(githubBudgetLow(budget(312, minute), minute)).toEqual([]);
});

describePglite((open) => {
  test("runner disk alerts follow the latest active runner filesystem report", async () => {
    const { db } = await open();
    const { pair } = await workspaceWithRunners(db);
    const runner = await pair("agentbox", 1, null);
    const gb = 1024 ** 3;
    const sizes = { totalBytes: 100 * gb, totalInodes: 100, freeInodes: 90 };
    const fs = { ...sizes, mount: "/tmp", freeBytes: 24 * gb };
    const work = { ...fs, mount: "/work", freeBytes: 9 * gb, freeInodes: 24 };
    const small = { ...fs, mount: "/small", totalBytes: 4 * gb, freeBytes: gb };
    await recordRunnerHostStatus(db, runner, { filesystems: [fs, work, small] }, 1);
    const alerts = () =>
      readAlerts(db, 3).then((rows) => rows.filter(({ id }) => id.startsWith("runner_disk_low:")));
    expect((await alerts()).map(({ id, severity, since }) => [id, severity, since])).toEqual([
      ["runner_disk_low:agentbox:/tmp", "warning", 1],
      ["runner_disk_low:agentbox:/work", "critical", 1],
      ["runner_disk_low:agentbox:/work:inodes", "warning", 1],
      ["runner_disk_low:agentbox:/small", "critical", 1],
    ]);
    const recovered = { ...fs, freeBytes: 30 * gb };
    await recordRunnerHostStatus(db, runner, { filesystems: [recovered] }, 2);
    expect(await alerts()).toEqual([]);
    await recordRunnerHostStatus(db, runner, { filesystems: [fs] }, 3);
    await seed(db, (q) => q.orm.update(q.t.runner).set({ status: "revoked", revokedAt: 3 }));
    expect(await alerts()).toEqual([]);
  });
});

describeSharedPglite((db) => {
  test.each([0, 1, 2])("critical alerts for %i Closeout policy outages", async (count) => {
    const store = db();
    const repos = ["app", "tool"].slice(0, count);
    for (const id of ["one", "two", "other"]) {
      await insertQueuedItem(store, { id, sessionKey: id, now: NOW });
      const repo = id === "other" ? "healthy" : "app";
      await bindWorkItemRepository(store, id, {
        owner: "Paws",
        repo,
        remoteUrl: `https://github.com/Paws/${repo}`,
      });
    }
    for (const repo of repos)
      await store.run((q) =>
        recordPolicyOutageSteps(q, {
          repository: `paws/${repo}`,
          error: "Missing policy",
          reason: "unreadable",
          policyPath: ".agents/closeout.yaml",
          main: "abc",
          changedBy: null,
          now: NOW,
        }),
      );
    const alerts = async () =>
      (await readAlerts(store, NOW)).filter(({ id }) => id.startsWith("closeout_policy_missing:"));
    expect((await alerts()).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      repos.map((repo) => ({
        id: `closeout_policy_missing:paws/${repo}`,
        severity: "critical",
        title: `paws/${repo} has no usable Closeout policy on main`,
        detail: `Missing policy. ${repo === "app" ? 2 : 0} items wait and start once main has a valid .agents/closeout.yaml.`,
        since: NOW,
      })),
    );
    for (const repo of repos) await store.run((q) => endPolicyOutageSteps(q, `paws/${repo}`));
    expect(await alerts()).toEqual([]);
  });

  test.each([
    [
      "no-answer",
      ".agents/closeout.yaml",
      "Paws can't read the Closeout policy of paws/app",
      "Example Host has not answered for 30 min (HTTP 500). 0 items wait and start once Paws can read .agents/closeout.yaml again.",
    ],
    [
      "folder",
      ".agents/paws.yaml",
      "Paws can't read the .agents/paws.yaml of paws/app",
      "Paws could not read its copy of the folder for 30 min (HTTP 500). Queued items start once Paws can read .agents/paws.yaml again.",
    ],
    [
      "unreadable",
      ".agents/paws.yaml",
      "paws/app has no usable .agents/paws.yaml on main",
      "HTTP 500. Queued items start once main has a valid .agents/paws.yaml.",
    ],
  ] as const)("an alert about a %s outage of %s says why", async (reason, path, title, detail) => {
    await db().run((q) =>
      recordPolicyOutageSteps(q, {
        ...{ repository: "paws/app", error: "HTTP 500", reason, policyPath: path, path },
        ...{ main: "", changedBy: null, now: NOW },
      }),
    );
    const alerts = await readAlerts(db(), NOW, undefined, undefined, "Example Host");
    expect(alerts.find(({ id }) => id === "closeout_policy_missing:paws/app")).toMatchObject({
      title,
      detail,
    });
  });

  test("five recent rounds for a check in one repository warn with their turn tokens", async () => {
    for (let i = 0; i < 6; i++) {
      const itemId = `item-${i}`;
      const startedAt = NOW - (i === 0 ? 61 : 1) * MIN;
      const round = { id: itemId, itemId, linearIdentifier: itemId, round: 1, startedAt };
      const turn = { commandId: itemId, itemId, runnerId: "r", ownerUserId: "u", startedAt };
      const usage = { id: itemId, commandId: itemId, workspaceId: "w", observedAt: NOW };
      await seed(
        db(),
        (q) =>
          q.orm.insert(q.t.fixRecord).values({
            ...round,
            repository: "paws/app",
            reason: "findings",
            triggers: { closeoutChecks: ["rules"] },
          }),
        (q) =>
          q.orm
            .insert(q.t.runnerExecutionUsage)
            .values({ ...turn, role: "implementer", purpose: "work" }),
        (q) =>
          q.orm
            .insert(q.t.agentUsage)
            .values({ ...usage, agent: "codex", reported: true, totalTokens: 10 * i }),
      );
      const warning = (await readAlerts(db(), NOW)).find(({ id }) => id === "fix_rounds_spent");
      if (i < 5) expect(warning).toBeUndefined();
      else
        expect(warning).toMatchObject({
          severity: "warning",
          detail: "rules in paws/app: 5 fix rounds used 150 tokens.",
        });
    }
  });
});

describeSharedPglite((store) => {
  test.each([
    [20_000, 30, "warning"],
    [50_000, 30, "critical"],
    [10_000, 30, undefined],
    [10_000, 60, "warning"],
    [10_000, 201, "critical"],
    [15_000, 50, undefined],
  ] as const)("load alerts for a %i ms tick and %i ms lag", async (tick, lag, severity) => {
    const db = store();
    const metric = (name: string, max: number, labels = {}, count = 1) => ({
      name,
      labels,
      count,
      sum: max * count,
      max,
      minute: NOW - MIN,
    });
    await seed(db, (q) =>
      q.orm
        .insert(q.t.metricMinute)
        .values([
          metric("job.run", tick - 1000, { queue: "scheduler.tick", outcome: "ok" }, 3),
          metric("job.run", tick + 3000, { queue: "scheduler.tick", outcome: "failed" }),
          metric("job.run", 20_000, { queue: "busy" }, 20),
          metric("process.event_loop_lag", lag),
          metric("job.wait", 400_000, { queue: "run.resume" }),
          metric("job.wait", 900_000, { queue: "unrelated" }),
          { ...metric("job.wait", 900_000, { queue: "run.reverify" }), minute: NOW - 16 * MIN },
        ]),
    );
    const alerts = await readAlerts(db, NOW);
    const overload = alerts.find(({ id }) => id === "paws_overloaded");
    expect(overload?.severity).toBe(severity);
    expect(alerts.find(({ id }) => id === "resume_waiting")).toMatchObject({
      severity: "warning",
      detail: "run.resume waited 400.0 s in the last 15 minutes.",
    });
    expect(await readAlerts(db, NOW + 15 * MIN)).toEqual([]);
  });

  test("running alerts track lease and progress for the current run, and active slot capacity", async () => {
    const db = store();
    const { pair, workspace } = await workspaceWithRunners(db);
    const runnerId = await pair("agentbox", 10, null, "none");
    const now = RUNNER_NOW;
    for (let i = 0; i < 11; i++) {
      const id = `PAS-${i}`;
      await insertQueuedItem(db, { id, now: now - 5 * MIN });
      await applyWorkItemEvent(db, id, "dispatched", { now: now - (i < 2 ? 3 : 1) * MIN });
    }
    const previous = await insertRun(db, { itemId: "PAS-1", now: now - 30 * MIN });
    const run = await insertRun(db, { itemId: "PAS-1", now: now - 20 * MIN });
    await setCurrentRun(db, "PAS-1", run.id);
    const record = (runId: string, receivedAt: number, sequence = 1) =>
      seed(db, (q) =>
        q.orm
          .insert(q.t.runnerEvent)
          .values({ runId, generation: 1, sequence, receivedAt, payload: {} }),
      );
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values(
        [previous, run].map(({ id: runId }) => ({
          runId,
          runnerId,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: runId,
          leaseUntil: now + 30 * MIN,
        })),
      ),
    );
    await record(previous.id, now - MIN);
    const alerts = (at = now) => readAlerts(db, at);
    const runnerAlertDetail = async (at = now) =>
      (await alerts(at)).find(({ id }) => id === "running_without_runner")?.detail;
    expect(await runnerAlertDetail(now - 1)).toBe("PAS-0");
    expect(await runnerAlertDetail()).toBe("PAS-0, PAS-1 (no progress)");
    expect((await alerts()).find(({ id }) => id === "running_over_capacity")).toMatchObject({
      severity: "warning",
      detail: "11 items are running across 10 active runner slots.",
    });
    await record(run.id, now);
    await record(run.id, now - 21 * MIN, 2);
    expect(await runnerAlertDetail()).toBe("PAS-0");
    await applyWorkItemEvent(db, "PAS-0", "turn_ended", { now });
    expect((await alerts()).filter(({ id }) => id.startsWith("running_"))).toEqual([]);
    expect(await runnerAlertDetail(now + 20 * MIN)).toContain("PAS-1 (no progress)");
    await applyWorkItemEvent(db, "PAS-1", "turn_ended", { now: now + 20 * MIN });
    expect(await runnerAlertDetail(now + 20 * MIN)).not.toContain("PAS-1 (no progress)");
  });
  test("running no progress warns only for long-running items with quiet leased runs", async () => {
    const db = store();
    const { pair, workspace } = await workspaceWithRunners(db);
    const runnerId = await pair("agentbox", 10, null);
    const now = RUNNER_NOW;
    for (const [id, runningMinutes, eventMinutes] of [
      ["PAS-quiet", 25, null],
      ["PAS-stale", 30, 25],
      ["PAS-recent", 30, 5],
      ["PAS-new", 10, null],
    ] as const) {
      const startedAt = now - runningMinutes * MIN;
      await insertQueuedItem(db, { id, now: startedAt });
      await applyWorkItemEvent(db, id, "dispatched", { now: startedAt });
      const { id: runId } = await insertRun(db, { itemId: id, now: startedAt });
      await setCurrentRun(db, id, runId);
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId,
          runnerId,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: runId,
          leaseUntil: now + MIN,
        }),
      );
      if (eventMinutes !== null) {
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerEvent).values({
            runId,
            generation: 1,
            sequence: 1,
            receivedAt: now - eventMinutes * MIN,
            payload: {},
          }),
        );
      }
    }
    expect(
      (await readAlerts(db, now)).find(({ id }) => id === "running_no_progress"),
    ).toMatchObject({
      severity: "warning",
      detail:
        "PAS-quiet on agentbox (no events received), PAS-stale on agentbox (Fri 15 Jan 07:35 UTC)",
      count: 2,
    });
  });
});
