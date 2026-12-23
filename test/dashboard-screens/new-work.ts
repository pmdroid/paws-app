import type { Page } from "@playwright/test";
import { WORK_FILE_TYPES_TEXT } from "../../src/work-files";
import { issuesApi } from "./issues";
import type { Screen } from "./screen";

const api = issuesApi();
const megabyte = 1024 * 1024;

async function fillIn(page: Page, people = "team-leads.csv"): Promise<void> {
  await page.locator('#new-work summary, [data-panel-open="new-work-panel"]').first().click();
  const form = page.locator("#new-work");
  await form.locator('[name="title"]').fill("Email a weekly usage summary");
  await form
    .locator('[name="brief"]')
    .fill(
      "Send each team lead one email on Monday morning with last week's usage per repository.\n\nUse the numbers the Costs page already shows, so the two never disagree.",
    );
  await form
    .locator('[name="acceptanceCriteria"]')
    .fill("- One email per team lead\n- A lead can turn it off in Settings");
  await form.locator('[name="repository"]').selectOption("acme/platform");
  await form.locator('[name="file"]').setInputFiles([
    { name: "summary-layout.png", mimeType: "image/png", buffer: Buffer.alloc(1.4 * megabyte) },
    { name: people, mimeType: "application/octet-stream", buffer: Buffer.alloc(3_200) },
  ]);
}

export default [
  { name: "new-work", path: "/issues", api, act: async (page) => await fillIn(page) },
  {
    name: "new-work-template",
    path: "/issues",
    api: {
      ...api,
      "/api/work": {
        canStart: true,
        repositories: ["acme/platform", "acme/web"],
        modes: ["code", "answer", "plan"],
      },
      "/api/work/templates": {
        templates: [
          {
            id: "template-weekly-usage",
            name: "Weekly usage summary",
            title: "Review weekly repository usage",
            brief: "Summarize usage for the last seven days and identify meaningful changes.",
            acceptanceCriteria: "Use the dashboard cost totals. Include a short comparison.",
            repository: "acme/platform",
            mode: "answer",
          },
        ],
      },
    },
    act: async (page) => {
      await page.locator('#new-work summary, [data-panel-open="new-work-panel"]').first().click();
      await page.locator('[data-template-action="reuse"]').click();
      await page.waitForFunction(() => {
        const title = document.querySelector<HTMLInputElement>('[name="title"]');
        const mode = document.querySelector<HTMLSelectElement>('[name="mode"]');
        return title?.value === "Review weekly repository usage" && mode?.value === "answer";
      });
    },
  },
  {
    name: "new-work-error",
    path: "/issues",
    api,
    act: async (page) => {
      await page.route("**/api/work", async (route) =>
        route.request().method() === "POST"
          ? await route.fulfill({
              status: 409,
              json: { error: `Paws can't keep team-leads.xlsx. It takes ${WORK_FILE_TYPES_TEXT}.` },
            })
          : await route.fallback(),
      );
      await fillIn(page, "team-leads.xlsx");
      await page.locator('#new-work button[type="submit"]').click();
    },
  },
] satisfies Screen[];
