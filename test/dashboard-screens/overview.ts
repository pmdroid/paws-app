import type { Where } from "../../src/dashboard/src/work-place";
import { shown } from "../../src/dashboard/test/place";
import type { NeedsInputResponse, SetupResponse } from "../../src/dashboard/src/contract";
import {
  fullStatusFixture,
  overviewOf,
  statusFixture,
  workStatus,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, standaloneSession, statusApi, type Screen } from "./screen";

type Item = FullStatus["items"][number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(Date.parse(SCREEN_NOW) - ms).toISOString();

const setup: SetupResponse = {
  role: "admin",
  codeHost: true,
  issueVms: true,
  issueVmAllowance: true,
  vmProviders: ["host"],
  agent: true,
  delegated: true,
};

function row(
  id: string,
  title: string,
  where: Where,
  since: number,
  more: Partial<Item> = {},
): Item {
  return {
    ...fullStatusFixture().items.find((item) => item.id === "ENG-102")!,
    id,
    title,
    ...shown(where),
    runId: null,
    branch: null,
    source: { label: "Linear", url: `https://linear.app/acme/issue/${id}` },
    links: [],
    currentPhase: {
      code: where,
      text: where,
      kind: "waiting",
      since: ago(since),
      lastSignalAt: null,
    },
    status: { ...statusFixture({ ...shown(where), blockers: [], ...more }), since: ago(since) },
    ...more,
  };
}

const pull = (number: number, repository = "platform") => ({
  number,
  url: `https://github.com/acme/${repository}/pull/${number}`,
});
const on = (runner: string, since: number): Partial<Item> => ({
  doing: { kind: "running", runners: [runner], since: ago(since), stalled: false },
  activeMs: since,
});
const asks = (question: string, since: number): Partial<Item> => ({
  doing: { kind: "person", runners: [], since: ago(since), question },
});
const blockedBy = (...blockers: string[]): Partial<Item> => ({
  blockers,
  held: { reason: "blocked", blockers },
});
const startsVm = (since: number): Partial<Item> => ({
  doing: { kind: "vm", runners: [], since: ago(since) },
  currentPhase: {
    code: "issue_vm_installing",
    text: "Installing the runner on its issue VM",
    kind: "working",
    since: ago(since),
    lastSignalAt: null,
  },
});
const waitsForSlot = (since: number): Partial<Item> => ({
  doing: { kind: "slot", runners: [], since: ago(since) },
  held: { reason: "slot", blockers: [] },
  currentPhase: {
    code: "runner_wait",
    text: "Waiting for a runner",
    kind: "waiting",
    since: ago(since),
    lastSignalAt: null,
  },
});
const merged = (id: string, title: string, number: number, since: number) =>
  row(id, title, "merged", since, {
    pr: pull(number),
  });

const recentlyMerged = [
  merged("ENG-98", "Search settings, issues and pull requests from one palette", 478, HOUR),
  merged("ENG-97", "Add a search field to the export history", 476, 2 * HOUR),
  merged("ENG-96", "Show the actor in the audit log list", 475, 3 * HOUR),
  merged("ENG-95", "Keep export filters in the page address", 472, 4 * HOUR),
  merged("ENG-99", "Audit event schema v2", 474, 26 * HOUR),
];

const busy = fullStatusFixture();
busy.items = [
  row("ENG-103", "Signed URL delivery", "answer", 14 * MINUTE),
  row("ENG-100", "Retention policy enforcement job", "retry", 95 * MINUTE),
  row("ENG-116", "Ship schema-only models for exports and holds", "answer", 52 * MINUTE, {
    ...asks("Ship schema-only models first?", 52 * MINUTE),
  }),
  row("ENG-112", "Run the usage collector under a workspace account", "answer", 3 * HOUR, {
    ...asks("Choose option A, B or C", 3 * HOUR),
  }),
  row("ENG-109", "Find out how the five largest tables are pruned", "retry", 26 * HOUR, {
    ...asks("Drop unread export events?", 26 * HOUR),
  }),
  row("ENG-102", "CSV / JSON formatters", "agent", 52 * MINUTE, on("build-01", 52 * MINUTE)),
  row(
    "ENG-115",
    "Read the storage region from local config",
    "agent",
    34 * MINUTE,
    on("build-02", 34 * MINUTE),
  ),
  row("ENG-119", "Poll for finished exports once a minute", "closeout", 6 * MINUTE),
  row("ENG-101", "Export job worker", "delivery", 3 * HOUR, {
    pr: pull(479),
    mergePhase: "ci",
  }),
  row("ENG-106", "Enroll build runners with a narrow identity", "delivery", 18 * MINUTE, {
    pr: pull(481),
  }),
  row("ENG-104", "Admin export UI", "slot", 3 * HOUR, blockedBy("ENG-101", "ENG-102", "ENG-103")),
  row("ENG-118", "Sign in through the https callback", "slot", 34 * MINUTE, blockedBy("ENG-115")),
  row(
    "ENG-120",
    "Export inbox with keyboard triage",
    "slot",
    52 * MINUTE,
    blockedBy("ENG-116", "ENG-119"),
  ),
  row("ENG-121", "Rotate signing keys every month", "slot", 2 * MINUTE, startsVm(2 * MINUTE)),
  row("ENG-122", "Trim old export previews", "slot", 4 * MINUTE, waitsForSlot(4 * MINUTE)),
  ...recentlyMerged,
];
busy.mergeQueue[0]!.ciWait = {
  head: null,
  startedAt: ago(9 * MINUTE),
  checks: [],
  passed: 4,
  total: 6,
};
busy.verdicts.push({
  ...busy.verdicts.find((verdict) => verdict.itemId === "ENG-101")!,
  itemId: "ENG-119",
  decision: "running",
  attempt: 1,
  maxAttempts: 3,
});

const needsInput: NeedsInputResponse = {
  count: 4,
  items: (["ENG-103", "ENG-100", "ENG-116", "ENG-112"] as const).map((id) => ({
    questionId: null,
    itemId: id,
    itemKey: id,
    title: busy.items.find((item) => item.id === id)!.title,
    wait: "question",
    askedAt: Date.parse(ago(HOUR)),
  })),
};

const quiet = fullStatusFixture();
quiet.items = recentlyMerged;
quiet.runs = [];
quiet.questions = [];
quiet.verdicts = [];
quiet.mergeQueue = [];
quiet.mergedTimes = {
  since: ago(24 * HOUR),
  merged: 4,
  medianMs: 57 * MINUTE,
  p90Ms: 194 * MINUTE,
  states: [
    { state: "slot", ms: 12 * MINUTE },
    { state: "agent", ms: 34 * MINUTE },
    { state: "closeout", ms: 25 * MINUTE },
    { state: "answer", ms: 9 * MINUTE },
    { state: "delivery", ms: 7 * MINUTE },
  ],
};

const repository = "pmdroid/paws-app";
const other = "pmdroid/rulecheck";
const question = "Review rounds ran out on 4b317d5.";
const reviewIssue = "PAWS-4";
const standalone = overviewOf({
  ...busy,
  generatedAt: SCREEN_NOW,
  questions: [],
  items: [
    row(
      reviewIssue,
      "Install a plugin agent’s pinned ACP program on the runner and remove it when withdrawn",
      "answer",
      117 * MINUTE,
    ),
    row("PAW-281", "Preserve logs after a runner reconnects", "cancelled", 18 * MINUTE),
    row("PAW-279", "Fix the trailing newline in notebook exports", "retry", 24 * MINUTE),
    row("PAW-287", "Add a progress indicator to setup", "agent", 6 * MINUTE),
    row("PAW-286", "Plan incremental rule checks", "agent", 9 * MINUTE),
    row("PAW-278", "Include file paths in review findings", "delivery", 3 * MINUTE, {
      pr: pull(86, "rulecheck"),
    }),
    row("PAW-288", "Document the setup flow", "slot", 2 * MINUTE, blockedBy("PAW-287")),
    row("PAW-289", "Group check results by folder", "slot", 2 * MINUTE, startsVm(2 * MINUTE)),
    row("PAW-292", "Shorten runner names in logs", "slot", 4 * MINUTE, waitsForSlot(4 * MINUTE)),
    merged("PAW-277", "Keep scroll position on refresh", 314, 32 * MINUTE),
    row("PAW-276", "Explain the retry policy", "finished", 54 * MINUTE),
    merged("PAW-275", "Improve check failure messages", 81, HOUR),
    row("PAW-274", "Retry uploads in the background", "cancelled", 2 * HOUR),
  ],
});
standalone.questions = [
  {
    id: "Q-review",
    undeliveredTo: "Acme Tracker",
    title: question,
    itemId: reviewIssue,
    linkAsk: {
      kind: "rounds",
      title: question,
      detail:
        "The independent review failed 2 rounds and 9 findings are still open. Both rounds found new high-priority issues. Review launcher cleanup, shared dependencies and installer error handling before continuing.",
      review: { failedRounds: 2, openFindings: 9 },
    },
  },
];
standalone.trackerAlerts = [
  {
    id: "issue-provider:linear",
    label: "Linear",
    text: "Linear session webhooks aren't arriving; Paws is polling every minute",
    fix: "In Linear, open Settings > API > Applications > Paws and re-enable its webhook.",
    lastOkAt: ago(8 * HOUR),
  },
];
for (const issue of standalone.issues) {
  issue.repository = ["PAW-286", "PAW-278", "PAW-275"].includes(issue.id) ? other : repository;
  if (issue.id === "PAW-281") {
    Object.assign(issue, {
      ...shown("resume"),
      ...{ workItemId: "paused", version: 1 },
      status: workStatus({ means: "paused", code: "paused", line: "Paused" }),
    });
  }
  if (issue.id === "PAW-279")
    Object.assign(issue, {
      status: workStatus({ means: "failed", code: "failed", line: "Failed" }),
      workItemId: "failed",
      version: 2,
    });
  const update =
    issue.id === "PAW-287"
      ? "Implementing the progress indicator"
      : issue.id === "PAW-286"
        ? "Inspecting rule dependencies"
        : issue.id === "PAW-278"
          ? "CI · 4 of 5 checks passed"
          : null;
  if (update && issue.currentPhase)
    Object.assign(issue.currentPhase, { code: "update", text: update });
}
const runnerList = ["PAW-287", reviewIssue, "PAW-286", null].map((identifier, index) => ({
  id: `box-${index}`,
  name: `runner-0${index + 1}`,
  status: "active",
  idle: !identifier,
  metrics: { reportedAt: Date.parse(SCREEN_NOW) - 5000 },
  running: identifier ? [{ identifier }] : [],
}));

export default [
  {
    name: "overview",
    path: "/",
    api: { ...statusApi(busy), "/api/setup": setup, "/api/needs-input": needsInput },
  },
  {
    name: "issues-board",
    path: "/issues",
    widths: [1440, 1024, 390],
    api: {
      ...statusApi(busy),
      "/api/setup": setup,
      "/api/overview": standalone,
      "/api/auth/session": standaloneSession,
      "/api/needs-input": {
        count: 1,
        items: [
          {
            ...needsInput.items[0],
            itemId: reviewIssue,
            itemKey: reviewIssue,
            title: standalone.issues[0]!.title,
          },
        ],
      },
      "/api/runners": { runners: runnerList },
      "/api/work": {
        canStart: true,
        repositories: [repository, other],
      },
      "/api/work/proposals": {
        proposals: [
          {
            itemId: "proposal-1",
            key: "PAW-291",
            proposedPriority: "high",
            proposedBy: "admin",
            proposedByName: "Jamie Chen",
            proposedAt: Date.parse(SCREEN_NOW) - 3 * HOUR,
            title: "Add keyboard shortcuts for questions",
            brief: "Make exports usable from the keyboard.",
            repository,
            version: 1,
          },
          {
            itemId: "proposal-2",
            key: "PAW-290",
            proposedAt: Date.parse(SCREEN_NOW) - 26 * HOUR,
            title: "Audit slow checks",
            brief: "Review check timings.",
            repository: other,
            version: 1,
          },
        ],
      },
    },
    ready: ".kb-view",
  },
  {
    name: "overview-quiet",
    path: "/",
    api: {
      ...statusApi(quiet),
      "/api/setup": setup,
      "/api/needs-input": { count: 0, items: [] } satisfies NeedsInputResponse,
    },
  },
] satisfies Screen[];
