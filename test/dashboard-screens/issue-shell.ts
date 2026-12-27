import type { Page } from "@playwright/test";
import { fullStatusFixture, issueResource } from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

const full = fullStatusFixture();
for (const run of full.runs) if (run.id === "r-102") run.runner = "runner-02";
const api = statusApi(full);
api["/api/issues/ENG-102"] = {
  ...issueResource(full, "ENG-102"),
  preview: {
    itemId: "ENG-102",
    runId: "r-102",
    url: "https://demo.example.ts.net:20417/",
    head: "aaff4422".repeat(5),
  },
  request: {
    description: "Stream the CSV and JSON formatters so large exports use bounded memory.",
    acceptanceCriteria: "Export a million rows without holding the entire result in memory.",
  },
};

const widths = [1440, 390];

async function simple(page: Page): Promise<void> {
  await showIssueView(page, "simple");
}

async function detailed(page: Page): Promise<void> {
  await showIssueView(page, "detailed");
}

async function fullTranscript(page: Page): Promise<void> {
  await detailed(page);
  await page.locator('.issue-layout button[data-action="issue-full"][data-full="true"]').click();
  await page.locator('.issue-layout[data-issue-full="true"]').waitFor();
}

export default [
  {
    name: "issue-shell-running-simple",
    path: "/issues/ENG-102",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: simple,
  },
  {
    name: "issue-shell-running-detailed",
    path: "/issues/ENG-102",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: detailed,
  },
  {
    name: "issue-shell-description-detailed",
    path: "/issues/ENG-102",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: async (page: Page) => {
      await detailed(page);
      // Why: On the base dashboard the request is already expanded.
      if (await page.locator("#issue-request [data-request-description]").isVisible()) return;
      await page.locator("#issue-request-toggle").click();
      await page.locator("#issue-description").waitFor();
      const toggle = page.locator("#issue-rail-toggle");
      if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
      await page.locator("#issue-details").waitFor({ state: "hidden" });
      await page.locator("#issue-description").waitFor();
    },
  },
  {
    name: "issue-shell-running-full-transcript",
    path: "/issues/ENG-102",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: fullTranscript,
  },
  {
    name: "issue-shell-merged-simple",
    path: "/issues/ENG-99",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: simple,
  },
  {
    name: "issue-shell-merged-detailed",
    path: "/issues/ENG-99",
    api,
    widths,
    ready: ".issue-layout .issue-title",
    act: detailed,
  },
] satisfies Screen[];
