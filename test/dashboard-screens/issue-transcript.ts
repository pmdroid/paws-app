import type { Page } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusActivity,
  StatusItem,
  StatusRun,
  TranscriptEntry,
} from "../../src/dashboard/src/contract";
import { timeCostFor } from "../../src/dashboard/src/live/time-costs";
import {
  fullStatusFixture,
  issueResource,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";
import { showIssueView, standaloneSession, statusApi, type Screen } from "./screen";

const ID = "ENG-102";
const RUN = "r-102";
const at = (clock: string) => `2026-10-09T${clock}:00.000Z`;

const DIFF = [
  "diff --git a/packages/audit/format/csv.ts b/packages/audit/format/csv.ts",
  "--- a/packages/audit/format/csv.ts",
  "+++ b/packages/audit/format/csv.ts",
  "@@ -1,4 +1,6 @@",
  "-export function toCsv(rows: Row[]): string {",
  '-  return [header(rows[0]), ...rows.map(line)].join("\\n");',
  "+export async function* toCsv(pages: AsyncIterable<Row[]>): AsyncGenerator<string> {",
  "+  let first = true;",
  "+  for await (const rows of pages) {",
  "+    if (first) yield header(rows[0]);",
  "+    first = false;",
  "+    yield* rows.map(line);",
].join("\n");

const ACTIVITY: StatusActivity[] = [
  { at: at("21:40"), kind: "system", text: "ACP session started with Gemini." },
  {
    at: at("21:48"),
    kind: "thought",
    text: "I'll check how the export rows are read, then make the CSV formatter stream so a large export stays in constant memory.",
  },
  {
    at: at("21:50"),
    kind: "tool",
    text: "Read 2 files\npackages/audit/format/csv.ts    Builds the whole file in memory.\npackages/audit/format/index.ts  Picks a formatter by file type.",
  },
  {
    at: at("21:52"),
    kind: "thought",
    text: "The reader already yields rows a page at a time. I'll write each page as it arrives and keep the header on the first page only.",
  },
  { at: at("21:55"), kind: "tool", text: `Edited packages/audit/format/csv.ts\n${DIFF}` },
  {
    at: at("22:02"),
    kind: "thought",
    text: "I added tests for quoting, an empty page and a stream of a million rows.",
  },
  {
    at: at("22:06"),
    kind: "tool",
    text: "bun test packages/audit/format\n✓ quotes fields with commas\n✓ writes the header once\n✓ streams 1,000,000 rows\n3 pass\n0 fail",
  },
  { at: at("22:08"), kind: "ok", text: "typecheck: 0 errors" },
];

type Change = (item: StatusItem, run: StatusRun, full: FullStatus) => void;

function scenario(change: Change = () => {}): Record<string, unknown> {
  const full = fullStatusFixture();
  const item = full.items.find((entry) => entry.id === ID)!;
  const run = full.runs.find((entry) => entry.id === RUN)!;
  run.activity = structuredClone(ACTIVITY);
  change(item, run, full);
  const api = statusApi(full);
  const detail = api[`/api/issues/${ID}`] as IssueDetailResponse;
  // Why: The item's Paws session takes a message, so the steer form shows.
  detail.session = {
    pawsOnly: false,
    tracker: "Linear",
    mirrorQuestions: true,
    messageItemId: ID,
    activities: [],
    questions: [],
  };
  return api;
}

/* Why: Stopped work of a tracker that shows no Paws session. It starts fresh here like any other work. */
function startFresh(): Record<string, unknown> {
  const api = scenario((item, run) => {
    item.state = "stopped";
    item.links = [{ label: "SHOP-42", href: "https://acme.atlassian.net/browse/SHOP-42" }];
    run.state = "stopped";
  });
  const detail = api[`/api/issues/${ID}`] as IssueDetailResponse;
  detail.session = {
    ...{ pawsOnly: true, tracker: "Jira", mirrorQuestions: false },
    ...{ messageItemId: ID, startFresh: true, questions: [] },
    activities: [{ at: at("22:12"), kind: "response", body: "Cancelled from Jira." }],
  };
  return api;
}

const paused: Change = (item, run) => {
  item.doing = { kind: "paused", runners: [], since: null };
  run.state = "paused";
};

const conflict: Change = (item) => {
  item.timeline = [
    ...(item.timeline ?? []),
    {
      at: at("22:10"),
      kind: "restart",
      from: "merge_queue",
      to: "running",
      event: "restart",
      reason: "conflict",
      actor: null,
    },
  ];
};

const verifying: Change = (item, run) => {
  item.state = "verifying";
  run.state = "verifying";
};

/* Why: Scroll so the steer form sits near the top, below the page's 44px sticky bar, as a person reading the transcript would. */
async function showSteer(page: Page): Promise<void> {
  // Why: A string, because the screens are typed without the DOM library.
  await page.evaluate(
    'document.getElementById("issue-steer")?.scrollIntoView({ block: "start" }); window.scrollBy(0, -72);',
  );
}

async function detailed(page: Page): Promise<void> {
  await showIssueView(page, "detailed");
  await page.locator("#issue-tab-transcript").click();
  await page.locator(".issue-feed-entry").first().waitFor();
  await showSteer(page);
}

async function simple(page: Page): Promise<void> {
  await showIssueView(page, "simple");
  await page.locator("#issue-tab-transcript").click();
  await showSteer(page);
}

const SCENARIOS: [string, Change][] = [
  ["running", () => {}],
  ["paused", paused],
  ["conflict", conflict],
  ["verifying", verifying],
];

const TRANSCRIPT: TranscriptEntry[] = [
  { at: at("21:20"), kind: "system", text: "Agent turn ended.", session: 1 },
  ...ACTIVITY.map((entry) => ({
    ...entry,
    kind: entry.kind === "thought" ? ("system" as const) : entry.kind,
    session: 2,
  })),
];

const STANDALONE = "PAW-284";
const NOW = "2026-10-09T10:36:08.000Z";

function standalone(): Record<string, unknown> {
  const full = fullStatusFixture();
  const detail = issueResource(full, ID);
  const title = "Add exact text replacement to notebooks";
  const itemId = STANDALONE;
  const agent = "Claude Code";
  const startedAt = at("10:24");
  const askedAt = at("10:35");
  const state = "awaiting_input";
  detail.generatedAt = NOW;
  detail.project = {
    name: "Notebooks",
    team: "PAW",
    repo: "pmdroid/paws-app",
    workspace: "pmdroid",
  };
  detail.blocks = [];
  detail.issue = {
    ...detail.issue,
    id: itemId,
    title,
    agent,
    state,
    owner: "Jamie Chen",
    assignee: "Jamie Chen",
    project: { id: "notebooks", name: "Notebooks" },
    branch: "paws/notebook-edits",
    links: [],
    attempts: 1,
    pr: {
      number: 318,
      ci: { state: "pending", failed: [], at: askedAt },
      state: "open",
      url: "https://github.com/pmdroid/paws-app/pull/318",
      size: { files: 3, additions: 118, deletions: 14 },
    },
  };
  detail.issueVm = {
    provider: "exe-dev",
    providerLabel: "exe.dev",
    state: "awake",
    phase: "ready",
    since: startedAt,
    detail: null,
  };
  detail.request = {
    description: "Allow a user to replace an exact passage in a notebook.",
    acceptanceCriteria: "Keep the surrounding text and formatting intact.",
  };
  detail.runs = [
    {
      id: RUN,
      itemId,
      state,
      agent,
      runner: "runner-02",
      reviewer: "Codex",
      startedAt,
      attempt: 1,
      links: [],
      summary: "Waiting for a decision about repeated passages.",
      activity: [
        {
          at: startedAt,
          kind: "thought",
          text: "I found the notebook writer in `storage.ts`. I’ll add a way to edit just the selected passage.",
        },
        { at: at("10:25"), kind: "tool", text: "Read storage.ts" },
        {
          at: askedAt,
          kind: "thought",
          text: "The same passage can appear more than once in a notebook.",
        },
      ],
    },
  ];
  detail.session = {
    pawsOnly: true,
    mirrorQuestions: false,
    messageItemId: itemId,
    questions: [],
    activities: [
      {
        at: at("10:26"),
        kind: "thought",
        pawsUpdate: true,
        body: "Running codex exec review of 6c5932f..d326fc0.",
      },
      {
        at: at("10:27"),
        kind: "response",
        body: "Jamie Chen sent a message: Please keep the surrounding text and formatting intact.",
        personMessage: true,
      },
    ],
  };
  detail.questions = [
    {
      id: "Q-match",
      itemId,
      runId: RUN,
      title: "How should I handle multiple matches?",
      body: "",
      context: "",
      kind: "decision",
      urgency: "blocking",
      options: ["Require a unique match", "Replace the first match", "Replace all matches"],
      recommendedOption: 0,
      askedAt,
      claimedBy: null,
      links: [],
      answerable: true,
    },
  ];
  detail.workspaceLimits = { turns: 40, spendUsd: 10 };
  detail.timeCost = timeCostFor(
    [
      {
        workItemId: itemId,
        role: "issue",
        key: itemId,
        title,
        state,
        createdAt: Date.parse(startedAt),
        events: [
          {
            at: Date.parse(startedAt),
            fromState: "queued",
            toState: "running",
            event: "dispatched",
            kind: "transition",
            reason: null,
          },
          {
            at: Date.parse(askedAt),
            fromState: "running",
            toState: state,
            event: "blocking_question",
            kind: "ask",
            reason: "question",
          },
        ],
      },
    ],
    {
      agent: Array.from({ length: 18 }, (_, n) => ({
        id: `u${n}`,
        itemId,
        workspaceId: "workspace",
        commandId: `c${n}`,
        observedAt: Date.parse(startedAt) + n * 30_000,
        costMicros: n === 17 ? 133339 : 133333,
        currency: "USD",
        estimateMicros: null,
        estimable: false,
        turn: true,
      })),
      vms: [],
      ledger: [],
      ledgerDays: [],
    },
    Date.parse(NOW),
    () => null,
  );
  return {
    ...statusApi(full),
    [`/api/issues/${itemId}`]: detail,
    "/api/auth/session": standaloneSession,
    "/api/needs-input": {
      count: 1,
      items: [
        {
          itemId,
          itemKey: itemId,
          title,
          questionId: "Q-match",
          wait: "question",
          askedAt: Date.parse(askedAt),
        },
      ],
    },
    "/api/execution-controls": { available: true, actions: ["stop"] },
    "/api/setup": {
      role: "admin",
      codeHost: true,
      issueVms: true,
      issueVmAllowance: true,
      agent: true,
      delegated: true,
    },
  };
}

export default [
  {
    name: "issue-transcript-standalone",
    path: `/issues/${STANDALONE}`,
    api: standalone(),
    widths: [1440, 390],
    now: NOW,
    ready: ".issue-layout",
    act: async (page: Page) => {
      await showIssueView(page, "detailed");
      await page.locator("#issue-questions").waitFor();
    },
  },
  {
    name: "issue-transcript-start-fresh",
    path: `/issues/${ID}`,
    api: startFresh(),
    widths: [1440, 390],
    ready: "[data-issue-session]",
    act: async (page: Page) => {
      await showIssueView(page, "detailed");
      await page.locator("[data-issue-session]").scrollIntoViewIfNeeded();
    },
  },
  ...SCENARIOS.flatMap(([name, change]): Screen[] => {
    const api = scenario(change);
    return [
      {
        name: `issue-transcript-${name}-detailed`,
        path: `/issues/${ID}`,
        api,
        widths: [1440, 390],
        ready: "#issue-tab-transcript",
        act: detailed,
      },
      {
        name: `issue-transcript-${name}-simple`,
        path: `/issues/${ID}`,
        api,
        widths: [1440, 390],
        ready: "#issue-tab-transcript",
        act: simple,
      },
    ];
  }),
  {
    name: "issue-transcript-full",
    path: `/runs/${RUN}/transcript`,
    api: { "/api/runs/transcript": TRANSCRIPT },
    widths: [1440, 390],
    ready: ".issue-feed-entry",
  },
] satisfies Screen[];
