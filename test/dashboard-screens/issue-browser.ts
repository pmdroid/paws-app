import type {
  IssueListItem,
  IssueDetailResponse,
  OverviewResponse,
} from "../../src/dashboard/src/contract";
import overview from "./overview";
import transcript from "./issue-transcript";
import type { Screen } from "./screen";

const base: Record<string, unknown> = overview.find((s) => s.name === "overview-standalone")!.api!;
const example = transcript.find((s) => s.name === "issue-transcript-standalone")!.api!;
const overviewData = base["/api/overview"] as OverviewResponse;
const detail = example["/api/issues/PAW-284"] as IssueDetailResponse;
const descriptions: Record<string, string> = {
  "PAW-284": "How should I handle multiple matches?",
  "PAW-281": "Paused by Jamie Chen",
  "PAW-279": "Notebook tests failed in Closeout",
};
const issues: IssueListItem[] = overviewData.issues.map((row, index) => {
  const finished = row.state === "merged" || row.state === "completed";
  return {
    id: row.id,
    title: row.title,
    state: row.state,
    workState: row.workState,
    version: row.version ?? 1,
    ...(finished ? { archivable: true } : {}),
    owner: index % 2 === 0 ? "Jamie Chen" : "Aisha Khan",
    ownerId: index % 2 === 0 ? "admin" : "aisha",
    project: { id: "notes", name: "Notebooks" },
    blockers: row.blockers,
    agent: "claude",
    mode: row.mode,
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
    path: "/issues",
    widths: [1440, 1920, 1024, 390],
    api: {
      ...base,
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
] satisfies Screen[];
