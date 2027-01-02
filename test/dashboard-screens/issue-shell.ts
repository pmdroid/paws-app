import type { Page } from "@playwright/test";
import { fullStatusFixture, issueResource } from "../../src/dashboard/test/fixtures";
import { waitForIssueView, statusApi, type Screen } from "./screen";

const full = fullStatusFixture();
for (const run of full.runs) if (run.id === "r-102") run.runner = "runner-02";
const api = statusApi(full);
api["/api/issues/ENG-102"] = {
  ...issueResource(full, "ENG-102"),
  preview: {
    itemId: "ENG-102",
    runId: "r-102",
    url: "https://demo.example.test:20417/",
    head: "aaff4422".repeat(5),
  },
  request: {
    description: "Stream the CSV and JSON formatters so large exports use bounded memory.",
    acceptanceCriteria: "Export a million rows without holding the entire result in memory.",
  },
};

const widths = [1440, 390];

export default [
  {
    name: "issue-shell-running-detailed",
    path: "/issues/ENG-102",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: waitForIssueView,
  },
  {
    name: "issue-shell-description-detailed",
    path: "/issues/ENG-102#issue",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: async (page: Page) => {
      await waitForIssueView(page);
      const toggle = page.locator('#issue-request-toggle[aria-expanded="false"]');
      if (await toggle.isVisible()) await toggle.click();
      await page.locator("#issue-description").waitFor();
    },
  },
  {
    name: "issue-shell-running-full-transcript",
    path: "/issues/ENG-102#transcript",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: async (page: Page) => {
      await waitForIssueView(page);
      await page.locator(".issue-chat").waitFor();
    },
  },
  {
    name: "issue-shell-merged-detailed",
    path: "/issues/ENG-99",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: waitForIssueView,
  },
] satisfies Screen[];
