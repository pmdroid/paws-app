import { expect, test } from "bun:test";
import type { z } from "zod";
import { dashboardContracts as routes, type StatusServerOptions } from "../src/dashboard";
import { send } from "../src/http-contract";

type Starts = NonNullable<StatusServerOptions["issueStarts"]>;
type Body<K extends keyof typeof routes> = z.infer<(typeof routes)[K]["responses"][200]>;
type Matches<T, R extends T> = R;
export type DashboardResponses = [
  Matches<{ trackers: Awaited<ReturnType<Starts["trackers"]>> }, Body<"trackers">>,
  Matches<
    Awaited<ReturnType<Starts["start"]>>,
    Body<"start"> | z.infer<(typeof routes.start.responses)[201]>
  >,
];

const at = "2026-01-01T00:00:00Z";
const base = { source: "live", generatedAt: at };
const project = { name: "Project", team: "Team", repo: "example", workspace: null };
const currentPhase = { code: "run", text: "Run", kind: "working", since: at, lastSignalAt: at };
const waitingFor = { kind: "quota", text: "Quota", until: 5 };
const identity = { id: "1", title: "Work", project: null };
const workStatus = {
  ...{ means: "waiting", code: "merge.ci", line: "Waiting for CI", outcome: null },
  ...{ since: at, until: at, lastSignalAt: at, silent: 1 },
  who: { kind: "team", name: "Release" },
  act: { kind: "answer", label: "Answer", href: "/issues/1" },
  step: { id: "merge", title: "Merge it", plugin: null, run: null },
  facts: { why: "checks", passed: 1, total: 2 },
};
const item = {
  ...identity,
  status: workStatus,
  state: "running",
  blockers: [],
  currentPhase,
  version: 1,
  repository: "repo",
  workState: "paused",
  activeMs: 1,
  held: { reason: "paused", blockers: [], files: ["a"] },
  queue: { position: 1, busySlots: 1, totalSlots: 1, ownerCap: 1, waitingFor },
  doing: {
    kind: "running",
    runners: ["desk"],
    since: at,
    until: at,
    agent: "sample",
    question: "1",
    stalled: false,
    phase: "agent",
  },
  stateTimes: { since: at, until: at, current: "running", states: [{ state: "running", ms: 10 }] },
};
const pr = {
  number: 1,
  url: "url",
  title: "change",
  state: "merged",
  openedAt: at,
  head: "abc",
  mergeSha: "def",
  mergeUrl: "url",
  mergedAt: at,
  ci: { state: "passed", failed: [], at },
  size: { files: 1, additions: 2, deletions: 0 },
};
const ciWait = {
  head: "abc",
  startedAt: at,
  passed: 1,
  total: 1,
  checks: [
    {
      name: "test",
      state: "passed",
      url: null,
      startedAt: at,
      completedAt: at,
      logTail: null,
      logPath: "log",
      logSource: "actions",
      required: true,
    },
  ],
};
const issues = {
  ...base,
  project,
  issues: [
    {
      ...item,
      agent: "sample",
      owner: "Ada",
      ownerId: "1",
      archivedAt: at,
      archivable: true,
      finishedAt: at,
      pullNumber: 1,
      origin: { via: "mcp", proposedBy: "Ada", client: "client" },
      source: { label: "tracker", url: null },
    },
  ],
};
const review = { failedRounds: 1, openFindings: 2 };
const linkAsk = { kind: "rounds", title: "Review", detail: "Ready", review };
const overview = {
  ...base,
  issues: [
    {
      ...item,
      workItemId: "1",
      pr,
      mergePhase: "ci",
      mergeDetail: "running",
      ciWait,
      mergeQueue: { repository: "repo", position: 1, total: 1, ahead: null, rechecking: true },
      timeline: [
        {
          at,
          kind: "ask",
          from: "running",
          to: "paused",
          event: "ask",
          reason: null,
          actor: null,
          runIds: [1],
        },
      ],
      visualReviews: [{ round: 1, state: "accepted" }],
      run: { state: "paused", usagePause: { agent: "sample", resumeAt: at } },
      verdict: { decision: "accepted", attempt: 1, maxAttempts: 2, failingCheck: null },
    },
  ],
  questions: [{ id: "q", itemId: "1", title: "Review", linkAsk }],
  mergedTimes: null,
  trackerAlerts: [],
  pushOutages: [],
  mergeQueueCount: 1,
};
const settings = { order: "queue", mainMoved: "green", rule: null };
const mergeQueue = {
  ...base,
  project,
  entries: [
    {
      itemId: "1",
      position: 1,
      repository: "repo",
      enqueuedAt: at,
      acceptedAt: at,
      waitingFor: "ci",
      detail: null,
      settings,
      steps: [],
      ciWait,
      waiting: { kind: "pr_ci", runUrl: null, since: at },
      after: { itemId: "0", files: ["a"] },
    },
  ],
  history: [],
  issues: [
    {
      ...identity,
      status: workStatus,
      owner: "Ada",
      ownerId: "1",
      pr,
      branch: "test",
      mergePhase: "ci",
    },
  ],
  pushOutages: [],
};
const trackers = [{ source: "sample", label: "Sample", hint: "Link", example: "1" }];
for (const [contract, status, body] of [
  [routes.issues, 200, issues],
  [routes.overview, 200, overview],
  [routes.mergeQueue, 200, mergeQueue],
  [routes.trackers, 200, { trackers }],
  [routes.start, 200, { existing: "1" }],
  [routes.start, 201, { id: "1", url: null, label: "Sample" }],
] as const) {
  test(`${contract.method} ${contract.path} keeps the full ${status} body`, async () => {
    expect(await send(contract, status, body).json()).toEqual(body);
  });
}
