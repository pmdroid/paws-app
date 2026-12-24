import type { NeedsInputResponse, SetupResponse } from "../../src/dashboard/src/contract";
import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

type Item = FullStatus["items"][number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(Date.parse(SCREEN_NOW) - ms).toISOString();

const setup: SetupResponse = {
  role: "admin",
  linear: true,
  github: true,
  issueVms: true,
  issueVmAllowance: true,
  agent: true,
  delegated: true,
};

function row(
  id: string,
  title: string,
  state: Item["state"],
  since: number,
  more: Partial<Item> = {},
): Item {
  return {
    ...fullStatusFixture().items.find((item) => item.id === "ENG-102")!,
    id,
    title,
    state,
    runId: null,
    branch: null,
    links: [{ label: "Linear", href: `https://linear.app/acme/issue/${id}` }],
    currentPhase: {
      code: state,
      text: state,
      kind: "waiting",
      since: ago(since),
      lastSignalAt: null,
    },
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
const merged = (id: string, title: string, number: number, since: number) =>
  row(id, title, "merged", since, {
    pr: pull(number),
    timeline: [
      {
        at: ago(since),
        kind: "transition",
        from: "merge_queue",
        to: "merged",
        event: "merged",
        reason: null,
        actor: null,
      },
    ],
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
  row("ENG-103", "Signed URL delivery", "awaiting_input", 14 * MINUTE),
  row("ENG-100", "Retention policy enforcement job", "needs_human", 95 * MINUTE),
  row("ENG-116", "Ship schema-only models for exports and holds", "awaiting_input", 52 * MINUTE, {
    ...asks("Ship schema-only models first?", 52 * MINUTE),
  }),
  row("ENG-112", "Run the usage collector under a workspace account", "awaiting_input", 3 * HOUR, {
    ...asks("Choose option A, B or C", 3 * HOUR),
  }),
  row("ENG-109", "Find out how the five largest tables are pruned", "needs_human", 26 * HOUR, {
    ...asks("Drop unread export events?", 26 * HOUR),
  }),
  row("ENG-102", "CSV / JSON formatters", "running", 52 * MINUTE, on("build-01", 52 * MINUTE)),
  row(
    "ENG-115",
    "Read the storage region from local config",
    "running",
    34 * MINUTE,
    on("build-02", 34 * MINUTE),
  ),
  row("ENG-119", "Poll for finished exports once a minute", "verifying", 6 * MINUTE),
  row("ENG-101", "Export job worker", "merge_queue", 3 * HOUR, {
    pr: pull(479),
    mergePhase: "ci",
  }),
  row("ENG-106", "Enroll build runners with a narrow identity", "merge_queue", 18 * MINUTE, {
    pr: pull(481),
    mergeQueue: { position: 2, total: 2, ahead: "ENG-101", repository: "acme/platform" },
  }),
  row("ENG-104", "Admin export UI", "queued", 3 * HOUR, blockedBy("ENG-101", "ENG-102", "ENG-103")),
  row("ENG-118", "Sign in through the https callback", "queued", 34 * MINUTE, blockedBy("ENG-115")),
  row(
    "ENG-120",
    "Export inbox with keyboard triage",
    "queued",
    52 * MINUTE,
    blockedBy("ENG-116", "ENG-119"),
  ),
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
    { state: "queued", ms: 12 * MINUTE },
    { state: "running", ms: 34 * MINUTE },
    { state: "verifying", ms: 25 * MINUTE },
    { state: "awaiting_input", ms: 9 * MINUTE },
    { state: "merge_queue", ms: 7 * MINUTE },
  ],
};

export default [
  {
    name: "overview",
    path: "/",
    api: { ...statusApi(busy), "/api/setup": setup, "/api/needs-input": needsInput },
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
