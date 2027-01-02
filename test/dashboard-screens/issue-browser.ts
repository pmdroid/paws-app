import { isAt } from "../../src/dashboard/src/work-place";
import type {
  IssueListItem,
  IssueDetailResponse,
  OverviewResponse,
} from "../../src/dashboard/src/contract";
import overview from "./overview";
import transcript from "./issue-transcript";
import { workStatus } from "../../src/dashboard/test/fixtures";
import type { Screen } from "./screen";

const base: Record<string, unknown> = overview.find((s) => s.name === "issues-board")!.api!;
const example = transcript.find((s) => s.name === "issue-transcript-standalone")!.api!;
const overviewData = base["/api/overview"] as OverviewResponse;
const detail = example["/api/issues/PAW-284"] as IssueDetailResponse;
const descriptions: Record<string, string> = {
  "PAW-281": "Paused by Jamie Chen",
  "PAW-279": "Notebook tests failed in Closeout",
};
// Why: The Issues preview answers the transcript's notebook question. Overview shows a review decision instead.
const question = detail.questions[0]!;
const rows: IssueListItem[] = [
  {
    ...detail.issue,
    repository: detail.project.repo,
    status: workStatus({ means: "person", code: "question", line: question.title }),
    currentPhase: {
      code: "awaiting_input",
      kind: "waiting",
      text: question.title,
      since: new Date(Date.parse(overviewData.generatedAt) - 12 * 60_000).toISOString(),
      lastSignalAt: null,
    },
  },
  ...overviewData.issues.filter((issue) => !isAt(issue, "answer")),
];
const issues: IssueListItem[] = rows.map((row, index) => {
  const finished = isAt(row, "merged") || isAt(row, "finished");
  return {
    id: row.id,
    title: row.title,
    state: row.state,
    reason: row.reason,
    step: row.step,
    ...(row.turnWaits ? { turnWaits: row.turnWaits } : {}),
    ...(row.interrupted ? { interrupted: row.interrupted } : {}),
    version: row.version ?? 1,
    ...(finished ? { archivable: true } : {}),
    owner: index % 2 === 0 ? "Jamie Chen" : "Aisha Khan",
    ownerId: index % 2 === 0 ? "admin" : "aisha",
    project: { id: "notes", name: "Notebooks" },
    blockers: row.blockers,
    agent: "claude",
    status: row.status,
    repository: row.repository,
    currentPhase: row.currentPhase && {
      ...row.currentPhase,
      text: descriptions[row.id] ?? row.currentPhase.text,
    },
  };
});
export default [
  {
    name: "issues-standalone",
    path: "/issues?view=list",
    widths: [1440, 1920, 1024, 390],
    api: {
      ...base,
      "/api/needs-input": example["/api/needs-input"],
      "/api/execution-controls": example["/api/execution-controls"],
      "/api/work/templates": { templates: [] },
      "/api/work/schedules": { schedules: [] },
      "/api/issues": {
        source: "live",
        project: detail.project,
        generatedAt: overviewData.generatedAt,
        issues,
      },
      "/api/issues/PAW-284": {
        ...detail,
        request: {
          acceptanceCriteria: null,
          description:
            "Let users replace an exact passage in a notebook without rewriting the entire entry.",
        },
      },
    },
    ready: ".issue-browser .il-row, .issue-list .issue-row",
    async act(page) {
      // Why: The base build has a table without an issue preview.
      if (await page.locator(".issue-list .issue-row").first().isVisible()) return;
      if ((page.viewportSize()?.width ?? 0) > 980)
        await page.locator(".issue-browser .issue-ask").waitFor();
    },
  },
  {
    name: "issues-board-cancelled",
    path: "/issues",
    widths: [1440, 1024, 390],
    api: base,
    ready: ".kb-view",
    async act(page) {
      await page.getByRole("button", { name: "Display options" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Show cancelled" }).click();
      await page.keyboard.press("Escape");
      await page.locator('[data-lane="cancelled"]').scrollIntoViewIfNeeded();
    },
  },
] satisfies Screen[];
