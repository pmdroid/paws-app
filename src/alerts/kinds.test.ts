import { createFakeCodeHost } from "../plugins";
import { expect, test } from "bun:test";
import type { Db } from "../db";
import { ALERT_KINDS, alertKind, createDeployLagCheck, readAlerts, type Alert } from "./index";

test.each([0, 1, 2])("the alert catalog with %i oversize repositories", async (count) => {
  const minute = 60_000;
  const now = Date.UTC(2026, 11, 2);
  const recent = now - minute;
  const since = now - 60 * minute;
  const old = now - 5 * 60 * minute;
  const at = recent;
  const labels = {};
  const failures = ["PAS-4", "PAS-5"].map((identifier) => ({
    identifier,
    base: "main",
    at,
    failedTests: [{ file: "example.test.ts", name: "example" }],
  }));
  const causes = ["PAS-6", "PAS-7"].map((itemId) => ({
    itemId,
    identifier: itemId,
    at,
    text: "same error",
  }));
  const front = { since, identifier: "C" };
  const episodes = Array.from({ length: 13 }, (_, index) => ({
    eventId: index * 2,
    itemId: `closeout-${index}`,
    turnEndedAt: now - (index < 3 ? 25 : 17) * minute,
    acceptedAt: index < 3 ? null : at,
    executing: false,
    checkMs: 0,
  }));
  const oversize = [
    { repository: "paws/app", vcpus: 64, memoryGb: 128, diskGb: 256, largest: "size-32", since },
    { repository: "paws/tool", vcpus: 96, memoryGb: 192, diskGb: null, largest: "size-32", since },
  ].slice(0, count);
  const critical = count !== 1;
  const holds = [
    { provider: "boat", status: 402, message: "unknown", since, until: now + 29 * minute },
  ].slice(0, count);
  const setup = {
    vms: Array.from({ length: critical ? 2 : 1 }, (_, index) => ({
      id: `vm-${index}`,
      provider: "boat",
      state: critical ? "failed" : "creating",
      stateAt: recent,
      createdAt: now - 11 * minute,
      operation: critical && index ? "create" : null,
      setupAt: critical && index ? recent - minute : null,
      failure: "Install failed",
    })),
    stops:
      count === 2
        ? []
        : Array.from({ length: 2 }, () => ({
            agent: "codex",
            at: recent,
            label: "Team",
            resetsAt: now + minute,
          })),
    accounts: count === 2 ? [{ id: "ac", agent: "codex" }] : [],
  };
  const facts = [
    [{ minute: recent, labels: { route: "/v1/heartbeat", status_class: "4xx" }, count: 30 }],
    [
      { name: "code_host.rate_remaining", gauge: 1, minute: recent, labels },
      { name: "code_host.rate_limit", gauge: 100, minute: recent, labels },
    ],
    {
      jobs: [{ itemId: "a", status: "failed", attempts: 5, lastError: "failed", at }],
      testTimeouts: [at, at, at],
      deadOutbox: [{ id: 1, op: "plan", error: "failed", at }],
      capacity: 0,
    },
    {
      accounts: [{ agent: "codex", accountId: "ac", label: "Team", resetsAt: now + minute, since }],
      paused: [],
      queued: [],
      mismatches: [
        { accountId: "ac", agent: "claude", runnerId: "r", runner: "b", since, others: ["a"] },
      ],
    },
    { waiting: [{ ...front, hold: null }], lastMergeAt: null, mainFailedChecks: null },
    [{ id: "C", name: "C", since: old }],
    [
      {
        name: "runner",
        reportedAt: recent,
        filesystems: [
          {
            mount: "/tmp",
            totalBytes: 100 * 1024 ** 3,
            freeBytes: 24 * 1024 ** 3,
            totalInodes: 100,
            freeInodes: 90,
          },
        ],
      },
    ],
    { holds: [], rounds: [] },
    [{ repository: "paws/app", since }],
    {
      oversize,
      holds,
      drivers: [{ itemId: "stranded", key: "PAS-12", driver: "none", since }],
      keys: [{ agent: "claude", reason: "refused", since }],
      budget: [{ month: "2026-12", level: 80, raisedAt: since, detail: "Paid costs are $80.00." }],
      stuckDeletes: [
        {
          id: "vm-0",
          itemId: "PAS-1",
          memberUserId: "ada",
          provider: "boat",
          failure: "The provider refused the delete",
          deleteFailures: 3,
          releasedAt: recent,
          stateAt: old,
          retryAt: now + 60 * minute,
        },
      ],
    },
    failures,
    causes,
    [{ agent: "codex", model: "test", message: "failed", since: recent, count: 3 }],
    [],
    [],
    [
      {
        name: "job.run",
        labels: { queue: "scheduler.tick" },
        minute: recent,
        sum: 20_000,
        count: 1,
      },
      { name: "job.wait", labels: { queue: "run.resume" }, minute: recent, max: 400_000 },
    ],
    [
      { identifier: "PAS-1", since, lease: null },
      {
        identifier: "PAS-2",
        since,
        lease: "run",
        runnerName: "runner",
        lastEventAt: null,
        runCreatedAt: since,
      },
    ],
    setup,
    [
      ...["PAS-8", "PAS-9", "PAS-10"].map((identifier) => ({
        identifier,
        reason: "merge_denied",
        body: "Merge refused",
        createdAt: recent,
      })),
      { identifier: "PAS-11", reason: "out_of_memory", body: "Out of memory", createdAt: recent },
    ],
    new Map([
      [
        "question",
        { provider: "tracker", undeliveredTo: "Tracker", error: "Unavailable", at: recent },
      ],
    ]),
    [{ repository: "paws/app", since, error: "Missing policy", waiting: 2 }],
    episodes,
    [
      { current: true, count: 10, medianFiles: 10, medianSecondsPerFile: 7 },
      { current: false, count: 30, medianFiles: 10, medianSecondsPerFile: 3 },
    ],
    [],
    [{ version: "git:abcdef" }],
    [{ version: "git:abcdef" }],
    [{ id: "r", name: "runner", version: "1.0.0" }],
  ];
  const db = { run: async () => facts.shift() } as unknown as Db;
  const source = {
    name: "paws/app",
    defaultBranch: async () => "main",
    missing: async () => ({ count: 1, committedAt: [old] }),
    contains: async () => false,
    latestRelease: async () => ({ version: "2.0.0", publishedAt: old }),
  };
  const deployLag = createDeployLagCheck(db, source, () => now);
  const alerts = await readAlerts(db, now, deployLag, undefined, createFakeCodeHost().plugin);
  expect(alerts.find(({ id }) => id === "issue_vm_setup_failing:boat")).toMatchObject({
    severity: critical ? "critical" : "warning",
    count: critical ? 2 : 1,
    detail: expect.stringContaining("vm-0"),
  });
  expect(alerts.find(({ id }) => id === "agent_quota_stops:codex")).toMatchObject({
    severity: count === 2 ? "critical" : "warning",
    detail: expect.stringContaining("Team resets"),
  });
  expect(facts).toEqual([]);
  expect(alerts.filter(({ id }) => alertKind(id) === "issue_vm_oversize")).toEqual(
    (
      [
        {
          id: "issue_vm_oversize:paws/app",
          severity: "critical",
          title: "paws/app asks for a larger issue VM than any available",
          detail:
            "Requested 64 vCPU / 128 GB / 256 GB disk; the largest available is size-32. Its items wait until .agents/paws.yaml asks for less or a larger provider is added.",
          since,
        },
        {
          id: "issue_vm_oversize:paws/tool",
          severity: "critical",
          title: "paws/tool asks for a larger issue VM than any available",
          detail:
            "Requested 96 vCPU / 192 GB / 0 GB disk; the largest available is size-32. Its items wait until .agents/paws.yaml asks for less or a larger provider is added.",
          since,
        },
      ] satisfies Alert[]
    ).slice(0, count),
  );
  expect(alerts.filter(({ id }) => alertKind(id) === "issue_vm_provider_refused")).toEqual(
    (
      [
        {
          id: "issue_vm_provider_refused:boat",
          severity: "critical",
          title: "boat refused to create issue VMs with HTTP 402",
          detail:
            "boat said: unknown. Paws creates no boat VMs until Wed 2 Dec 00:29 UTC, and items wait or use another provider.",
          since,
        },
      ] satisfies Alert[]
    ).slice(0, count),
  );
  expect([...new Set(alerts.map(({ id }) => alertKind(id)))].sort()).toEqual(
    ALERT_KINDS.map(({ id }) => id)
      .filter((id) => id !== "closeout_check_hold" && id !== "fix_rounds_spent")
      .filter(
        (id) => count > 0 || (id !== "issue_vm_oversize" && id !== "issue_vm_provider_refused"),
      ),
  );
});
