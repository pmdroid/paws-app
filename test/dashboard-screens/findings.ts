import type { Page } from "@playwright/test";
import type { FindingGroupsResponse, FindingsResponse, FindingView } from "../../src/dashboard";
import { fullStatusFixture, withOpenP1 } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, showIssueView, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const DAY = 86_400_000;
const before = (days: number) => new Date(now - days * DAY).toISOString();

function finding(
  id: number,
  severity: FindingView["severity"],
  place: string,
  text: string,
  age: number,
  items: FindingView["items"],
  patch: Partial<FindingView> = {},
): FindingView {
  const [path, lines] = place.split(":") as [string, string];
  return {
    id,
    repository: "acme/platform",
    path,
    lines,
    severity,
    review: "independent-review",
    text,
    bugClass: "",
    why: "pre-existing",
    firstSeenAt: before(age),
    lastSeenAt: before(age / 4),
    itemCount: items.length,
    items,
    status: "open",
    statusBy: null,
    statusAt: null,
    statusReason: null,
    filedIssue: null,
    ...patch,
  };
}

const RETENTION = { id: "ENG-118", title: "Retention policy enforcement job" };
const DELIVERY = { id: "ENG-112", title: "Signed URL delivery" };
const EXPORT = { id: "ENG-109", title: "Export job worker" };
const FORMATTERS = { id: "ENG-121", title: "CSV and JSON formatters" };

const findings = [
  finding(
    1,
    "P1",
    "src/db/retention.ts:88",
    "Legal-hold rows are deleted when the hold flag is null.",
    2,
    [RETENTION, DELIVERY, EXPORT],
    { bugClass: "Retention removes rows with unknown hold status" },
  ),
  finding(
    2,
    "P2",
    "apps/api/exports/deliver.ts:41",
    "Presigned URL has no expiry bound.",
    3,
    [DELIVERY],
    { review: "security-review" },
  ),
  finding(3, "P2", "src/runner/lease.ts:210", "Lease renewal ignores clock skew.", 4, [
    EXPORT,
    FORMATTERS,
  ]),
  finding(
    4,
    "P2",
    "src/exports/csv.ts:57-63",
    "Cells that start with an equals sign are written unescaped, so a spreadsheet runs them.",
    5,
    [FORMATTERS],
    { repository: "acme/web", review: "security-review" },
  ),
  finding(5, "P3", "docs/runner.md:12", "Install command is out of date.", 6, [EXPORT], {
    why: "below failOn",
  }),
  finding(6, "P3", "src/ui/date-range.tsx:134", "Unused time zone argument.", 9, [FORMATTERS], {
    repository: "acme/web",
    why: "below failOn",
  }),
];

const list: FindingsResponse = {
  findings,
  total: findings.length,
  counts: { P0: 0, P1: 1, P2: 3, P3: 2 },
  repositories: ["acme/platform", "acme/web"],
  reviews: ["independent-review", "security-review"],
};

const group = {
  workspaceId: "workspace",
  repository: "acme/platform",
  teamId: "team",
  runId: "run",
  createdAt: now - DAY * 0.68,
  status: "open",
  statusReason: null,
  filedIssue: null,
  action: null,
} as const;

const groups: FindingGroupsResponse = {
  canRun: true,
  canChange: true,
  enabled: true,
  lastRun: {
    id: "run",
    startedAt: Date.parse("2026-10-09T06:00:00Z"),
    finishedAt: Date.parse("2026-10-09T06:00:12Z"),
    status: "completed",
    tokens: 1500,
    groupCount: 2,
    error: null,
  },
  groups: [
    {
      ...group,
      id: "exports",
      title: "Bound what an export hands out",
      summary:
        "Give presigned URLs an expiry and escape spreadsheet formulas in one export safety change.",
      scope: "apps/api/exports and src/exports",
      suggestedIssue: "PAWS-42",
      memberIds: [2, 4],
      findings: [findings[1]!, findings[3]!],
    },
    {
      ...group,
      id: "time",
      title: "Read time from one clock",
      summary: "Use the database clock for lease renewal and drop the unused time zone argument.",
      scope: "src/runner/lease.ts and src/ui/date-range.tsx",
      suggestedIssue: null,
      memberIds: [3, 6],
      findings: [findings[2]!, findings[5]!],
    },
  ],
};

const api = {
  ...statusApi(),
  "/api/findings": list,
  "/api/finding-groups": groups,
  "/api/settings/findings": { grouping: true, groupingTime: "06:00" },
};
const none = { P0: 0, P1: 0, P2: 0, P3: 0 };
const path = "/findings";
const ready = "#finding-1";

function reviewApi() {
  const full = withOpenP1(fullStatusFixture());
  const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-100")!;
  const missingRow = {
    severity: "P2" as const,
    location: "src/retention/legacy.ts:7",
    explanation: "The old reader fails when the export is empty.",
    evidence: "The reader checks the row only after reading its ID.",
    preExisting: true,
    blocking: false,
    since: null,
  };
  verdict.reviews![0]!.rounds[0]!.findings = [
    missingRow,
    {
      ...missingRow,
      location: "src/retention/policy.ts:12",
      explanation: "The retention window ends one day early.",
      evidence: "The policy counts the day of the export twice.",
      filed: { identifier: "ENG-125", url: "https://linear.app/acme/issue/ENG-125" },
    },
  ];
  return statusApi(full);
}

export default [
  {
    name: "issue-review-findings",
    path: "/issues/ENG-100",
    api: reviewApi(),
    async act(page: Page) {
      await showIssueView(page, "detailed");
      if (await page.locator(".work-details-open").isVisible())
        await page.locator(".work-details-open").click();
      const menu = page.locator(".issue-actions-menu summary");
      if (await menu.isVisible()) await menu.click();
      await page.getByRole("button", { name: "Run history" }).click();
      await page.locator("section.review-findings").scrollIntoViewIfNeeded();
    },
  },
  { name: "findings", path, api, ready },
  {
    name: "findings-open",
    path,
    api,
    ready,
    act: async (page: Page) =>
      await page.getByRole("button", { name: "apps/api/exports/deliver.ts:41" }).click(),
  },
  {
    name: "findings-schedule",
    path,
    api,
    ready,
    widths: [1440],
    act: async (page: Page) =>
      await page.getByRole("button", { name: "Change", exact: true }).click(),
  },
  {
    name: "findings-groups",
    path,
    api,
    ready,
    async act(page: Page) {
      await page.getByRole("button", { name: /^Groups/ }).click();
      await page.getByRole("button", { name: "Bound what an export hands out" }).click();
    },
  },
  {
    name: "findings-empty",
    path,
    api: {
      ...api,
      "/api/findings": { ...list, findings: [], total: 0, counts: none },
      "/api/finding-groups": { ...groups, groups: [], lastRun: null },
    },
    ready: ".findings-empty",
  },
] satisfies Screen[];
