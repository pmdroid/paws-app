import { expect, test } from "bun:test";
import { recordRunnerHostStatus } from "../db";
import { describePglite, describeSharedPglite, seed } from "../../test/pglite-fixtures";
import { workspaceWithRunners } from "../../test/runner-slot-fixture";
import { readAlerts } from "./alerts";
import { normalizeFailure } from "../core";
import { agentQuotaExhausted, mergeStalled, sharedCheckFailures } from "./alerts";
import { githubBudgetLow } from "./alerts";

test.each([0, 1, 3])("quota alert with %i waiting issues", (count) => {
  const identifiers = Array.from({ length: count }, (_, i) => `PAS-${i + 1}`);
  const [alert] = agentQuotaExhausted(
    {
      accounts: [
        {
          agent: "claude",
          accountId: "account",
          label: "Team",
          resetsAt: Date.UTC(2026, 10, 29, 3, 30),
          since: 0,
        },
      ],
      paused: identifiers.map((identifier) => ({ agent: "claude", identifier })),
      queued: [],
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
    "Stopped after 3 retries. Classifier answer for PAS-2870 at position 12: JSON Parse error: Unrecognized token '>'",
    "Stopped after # retries. Classifier answer for <id> at position #: JSON Parse error: Unrecognized token '>'",
  ],
  [
    "tar: /var/lib/paws-runner/spool/01M8MB0HAT3V6FYKP6S98RBAHS/repo/src/index.ts: Cannot open: Function not implemented (ENOSYS) at 4f2a9c1e",
    "tar: ./work/01M8MC2QW7ZK3T9V5X1Y4B6N8D/repo/package.json: Cannot open: Function not implemented (ENOSYS) at 9b07d3e5a1c2",
    "tar: <path>: Cannot open: Function not implemented (ENOSYS) at <sha>",
  ],
])("normalizeFailure strips ids, SHAs, numbers and paths", (first, second, normalized) => {
  expect(normalizeFailure(first)).toBe(normalized);
  expect(normalizeFailure(second)).toBe(normalized);
});

const NOW = Date.UTC(2026, 10, 29, 12);
const HOUR = 60 * 60_000;
const FILE = "test/loop.e2e.test.ts";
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
