import { isAt, type StatusPlace, type Where } from "../../src/dashboard/src/work-place";
import { shown } from "../../src/dashboard/test/place";
import type {
  IssueListItem,
  IssueListResponse,
  MergeQueueResponse,
  StatusMergeEntry,
} from "../../src/dashboard/src/contract";
import type { Page } from "@playwright/test";
import {
  fullStatusFixture,
  issueList,
  mergeQueueOf,
  statusFixture,
} from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const minutesAgo = (minutes: number) =>
  new Date(Date.parse(SCREEN_NOW) - minutes * 60_000).toISOString();

const EXPORT = { id: "project-export", name: "Audit log export", url: null };
const BILLING = { id: "project-billing", name: "Usage billing", url: null };
const SEARCH = { id: "project-search", name: "Dashboard search", url: null };
const RUNNERS = { id: "project-runners", name: "Runner hardening", url: null };

type Row = Pick<
  IssueListItem,
  "id" | "title" | "state" | "reason" | "step" | "project" | "currentPhase"
> &
  Partial<IssueListItem>;

const issue = (row: Row): IssueListItem => ({
  blockers: [],
  ownerId: "admin",
  agent: "claude",
  ...row,
  status: statusFixture({ blockers: [], ...row }),
});

function aged(state: Where, minutes: number): Pick<IssueListItem, "stateTimes"> {
  return {
    stateTimes: {
      since: minutesAgo(minutes),
      until: SCREEN_NOW,
      current: state,
      states: [{ state, ms: minutes * 60_000 }],
    },
  };
}

type Phase = NonNullable<IssueListItem["currentPhase"]>;

const phase = (kind: Phase["kind"], code: string, text: string, minutes: number): Phase => ({
  code,
  text,
  kind,
  since: minutesAgo(minutes),
  lastSignalAt: minutesAgo(kind === "working" ? 0 : minutes),
});

const asks = (
  row: Omit<Row, keyof StatusPlace | "currentPhase">,
  question: string,
  minutes: number,
) =>
  issue({
    ...row,
    ...shown("answer"),
    currentPhase: phase("attention", "awaiting_input", "Waiting for your answer", minutes),
    doing: { kind: "person", runners: [], since: minutesAgo(minutes), question },
    ...aged("answer", minutes),
  });

const runs = (
  row: Omit<Row, keyof StatusPlace | "currentPhase">,
  runner: string,
  minutes: number,
) =>
  issue({
    ...row,
    ...shown("agent"),
    currentPhase: phase("working", "agent", `Running on ${runner}`, minutes),
    doing: { kind: "running", runners: [runner], since: minutesAgo(minutes) },
    activeMs: minutes * 60_000,
  });

const blocked = (
  row: Omit<Row, keyof StatusPlace | "currentPhase">,
  by: string[],
  minutes: number,
) =>
  issue({
    ...row,
    ...shown("slot"),
    blockers: by,
    currentPhase: phase(
      "attention",
      "blocked",
      `Blocked by ${by.join(", ").replace(/, ([^,]*)$/, " and $1")}`,
      minutes,
    ),
    ...aged("slot", minutes),
  });

const merged = (
  row: Omit<Row, keyof StatusPlace | "currentPhase" | "finishedAt">,
  pullNumber: number,
  hours: number,
) =>
  issue({
    ...row,
    ...shown("merged"),
    pullNumber,
    finishedAt: minutesAgo(hours * 60),
    currentPhase: phase("inactive", "merged", "Merged", hours * 60),
  });

const ISSUES: IssueListItem[] = [
  asks(
    { id: "ENG-118", title: "Export the audit log as signed CSV archives", project: EXPORT },
    "How long should export links stay valid?",
    14,
  ),
  issue({
    id: "ENG-121",
    title: "Meter runner minutes per repository",
    project: BILLING,
    agent: "codex",
    ...shown("retry"),
    currentPhase: phase("attention", "failed", "Closeout failed 3 of 3 rounds · unit", 95),
    ...aged("retry", 95),
  }),
  asks(
    {
      id: "ENG-109",
      title: "Split the audit event table by month",
      project: EXPORT,
      ownerId: "jonas",
    },
    "Ship the schema change on its own first?",
    52,
  ),
  asks(
    {
      id: "ENG-126",
      title: "Pick the ranking for search results",
      project: SEARCH,
      agent: "codex",
    },
    "Rank by date, by match, or by both?",
    180,
  ),
  asks(
    { id: "ENG-115", title: "Limit the runner event backlog", project: RUNNERS, ownerId: "mara" },
    "Drop runner events nobody has read?",
    1500,
  ),
  runs(
    { id: "ENG-130", title: "Stream large exports instead of buffering them", project: EXPORT },
    "build-01",
    52,
  ),
  runs(
    { id: "ENG-131", title: "Fix the flaky login redirect test", project: null, agent: "codex" },
    "build-02",
    34,
  ),
  issue({
    id: "ENG-128",
    title: "Highlight the matching words in search results",
    project: SEARCH,
    ownerId: "jonas",
    ...shown("closeout"),
    currentPhase: phase("working", "closeout", "Closeout round 1 of 3", 6),
    ...aged("closeout", 6),
  }),
  issue({
    id: "ENG-127",
    title: "Keep export jobs across a restart",
    project: EXPORT,
    ...shown("delivery"),
    pullNumber: 479,
    currentPhase: phase("waiting", "merge_queue", "Waiting for merge turn", 9),
    ...aged("delivery", 185),
  }),
  issue({
    id: "ENG-129",
    title: "Show the export's progress on the Costs page",
    project: BILLING,
    ownerId: "mara",
    ...shown("delivery"),
    pullNumber: 481,
    currentPhase: phase("waiting", "merge_queue", "Waiting for merge turn", 18),
    ...aged("delivery", 18),
  }),
  blocked(
    { id: "ENG-132", title: "Document the export format", project: EXPORT },
    ["ENG-118", "ENG-127", "ENG-130"],
    240,
  ),
  blocked(
    { id: "ENG-133", title: "Search closed issues too", project: SEARCH, agent: "codex" },
    ["ENG-126"],
    300,
  ),
  issue({
    id: "ENG-134",
    title: "Rotate runner certificates every 30 days",
    project: RUNNERS,
    ownerId: "jonas",
    ...shown("slot"),
    currentPhase: phase("waiting", "runner_queue", "Waiting for a free slot on build-01", 21),
    ...aged("slot", 21),
  }),
  merged(
    { id: "ENG-108", title: "Record who started each export", project: EXPORT, ownerId: "mara" },
    478,
    1,
  ),
  merged(
    { id: "ENG-107", title: "Add search to the issue list", project: SEARCH, agent: "codex" },
    477,
    2,
  ),
  merged({ id: "ENG-106", title: "Refuse runners with an old version", project: RUNNERS }, 475, 3),
  merged(
    {
      id: "ENG-104",
      title: "Show usage per team on the Costs page",
      project: BILLING,
      ownerId: "jonas",
    },
    474,
    4,
  ),
  merged({ id: "ENG-103", title: "Name the export files after the day", project: EXPORT }, 471, 26),
  merged({ id: "ENG-101", title: "Warn before a runner token expires", project: RUNNERS }, 468, 30),
];

const settings = { order: "queue", mainMoved: "ci", rule: null } as const;

const ENTRIES: StatusMergeEntry[] = [
  {
    position: 1,
    itemId: "ENG-127",
    repository: "acme/platform",
    acceptedAt: minutesAgo(20),
    waitingFor: "ci",
    settings,
    steps: [],
    ciWait: {
      head: "a1c9e07".padEnd(40, "0"),
      startedAt: minutesAgo(9),
      checks: [],
      passed: 4,
      total: 6,
    },
  },
  {
    position: 2,
    itemId: "ENG-129",
    repository: "acme/platform",
    acceptedAt: minutesAgo(18),
    waitingFor: "ahead",
    settings,
    steps: [],
  },
];

export function issuesApi(issues: IssueListItem[] = ISSUES): Record<string, unknown> {
  const full = fullStatusFixture();
  const list: IssueListResponse = { ...issueList(full), generatedAt: SCREEN_NOW, issues };
  const merge: MergeQueueResponse = {
    ...mergeQueueOf(full),
    generatedAt: SCREEN_NOW,
    entries: issues.length ? ENTRIES : [],
    history: [],
    issues: issues.map(({ id, title, project, status }) => ({
      id,
      title,
      owner: null,
      project,
      pr: null,
      branch: null,
      ...(id === "ENG-127" ? { mergePhase: "ci" as const } : {}),
      status,
    })),
  };
  return {
    ...statusApi(full),
    "/api/issues": list,
    "/api/merge-queue": merge,
    "/api/work": {
      canStart: true,
      reason: null,
      repositories: ["acme/platform", "acme/web"],
    },
  };
}

const api = issuesApi();
const archivable = issuesApi(
  ISSUES.map((item) =>
    isAt(item, "merged") && item.ownerId === "admin"
      ? { ...item, archivable: true, version: 3 }
      : item,
  ),
);
const press = async (page: Page, keys: string) => {
  for (const key of keys) await page.keyboard.press(key);
};

export default [
  { name: "issues", path: "/issues?view=list", api },
  {
    name: "issues-filter",
    path: "/issues?state=needs&project=project-export",
    api,
  },
  {
    name: "issues-selected",
    path: "/issues?view=list",
    api,
    act: async (page) => await press(page, "jxjjxjxj"),
  },
  {
    name: "issues-bulk-archive",
    path: "/issues?view=list",
    api: archivable,
    widths: [1440, 1024, 390],
    act: async (page) => {
      for (const id of ["ENG-107", "ENG-106"])
        await page.getByRole("checkbox", { name: `Select ${id}`, exact: true }).check();
    },
  },
  { name: "issues-empty", path: "/issues?view=list", api: issuesApi([]) },
] satisfies Screen[];
