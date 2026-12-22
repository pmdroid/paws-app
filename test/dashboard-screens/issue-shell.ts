import type { Page } from "@playwright/test";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

// The issue page's frame (header crumb and view button, intro, stage strip, rail, footer) on a
// running item and a merged one, in Simple, Detailed and the full transcript mode.
const full = fullStatusFixture();
for (const run of full.runs) if (run.id === "r-102") run.runner = "runner-02";
const api = statusApi(full);

const widths = [1440, 390];

async function detailed(page: Page): Promise<void> {
  await page.locator("#issue-view-toggle").click();
  await page.locator('.issue-layout[data-issue-view="detailed"]').waitFor();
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
    ready: '.issue-layout[data-issue-view="simple"] .issue-title',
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
    ready: '.issue-layout[data-issue-view="simple"] .issue-title',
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
