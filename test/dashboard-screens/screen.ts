import type { Page } from "@playwright/test";
import {
  fullStatusFixture,
  issueList,
  issueResource,
  mergeQueueOf,
  overviewOf,
  questionReaders,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";

export interface Screen {
  /** File name of the picture, unique across screens: lower case words joined by dashes. */
  name: string;
  /** Address under `/dashboard`, such as `/merge-queue`. */
  path: string;
  /**
   * What each GET address answers, with its query or, for every query, without. The fixture server
   * answers every address not listed.
   */
  api?: Record<string, unknown>;
  /** SVG pictures by address, for pages that show stored files. */
  pictures?: Record<string, string>;
  /** The status a listed GET address answers with instead of 200, such as 401 for a signed-out reader. */
  status?: Record<string, number>;
  /** The time the page thinks it is. */
  now?: string;
  /** Viewport widths; every width is 900 pixels high. */
  widths?: number[];
  /** Something the page shows once it is ready. */
  ready?: string;
  /** What a person does before the picture is taken, such as opening a row. */
  act?(page: Page): Promise<void>;
}

/** Select the desired issue view using the header's single directional toggle. */
export async function showIssueView(page: Page, mode: "simple" | "detailed"): Promise<void> {
  const layout = page.locator(".issue-layout[data-issue-view]");
  await layout.waitFor();
  if ((await layout.getAttribute("data-issue-view")) !== mode)
    await page.locator(`#issue-view-toggle[data-action="issue-mode"][data-mode="${mode}"]`).click();
  await page
    .locator(`.issue-layout[data-issue-view="${mode}"]:not([data-issue-full="true"])`)
    .waitFor();
}

export const SCREEN_NOW = "2026-10-09T22:15:00.000Z";

const GIB = 1024 ** 3;

function runner(id: string, name: string, cpuPercent: number) {
  return {
    id,
    name,
    ownerUserId: "admin",
    ownerName: "Aisha Khan",
    status: "active",
    metrics: {
      cpuPercent,
      memoryTotalBytes: 16 * GIB,
      memoryAvailableBytes: 9 * GIB,
      load1: 0.8,
      load5: 0.6,
      load15: 0.4,
      diskTotalBytes: 200 * GIB,
      diskFreeBytes: 120 * GIB,
      reportedAt: Date.parse(SCREEN_NOW) - 5_000,
    },
    os: { id: "ubuntu", version: "24.04" },
    version: "1.2.0",
    idle: false,
    agents: [{ agent: "claude", state: "signed-in" }],
  };
}

/** What the status addresses answer when the dashboard holds `full`. */
export function statusApi(full: FullStatus = fullStatusFixture()): Record<string, unknown> {
  const readers = questionReaders(full);
  return {
    "/api/overview": overviewOf(full),
    "/api/issues": issueList(full),
    "/api/merge-queue": mergeQueueOf(full),
    "/api/questions": readers.questions(),
    "/api/runners": {
      runners: [
        runner("01JRUNNER0000000000000000A", "build-01", 42),
        runner("01JRUNNER0000000000000000B", "build-02", 18),
      ],
      serverVersion: "1.2.0",
    },
    ...Object.fromEntries(
      full.questions.map((question) => [
        `/api/questions/${question.id}`,
        readers.question(question.id),
      ]),
    ),
    ...Object.fromEntries(
      full.items.map((item) => [`/api/issues/${item.id}`, issueResource(full, item.id)]),
    ),
  };
}
