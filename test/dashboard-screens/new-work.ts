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
  {
    name: "new-work-schedules",
    path: "/issues",
    api: {
      ...api,
      "/api/work/proposals": {
        proposals: [
          {
            itemId: "proposal-1",
            key: "PAWS-101",
            version: 1,
            title: "Review weekly repository usage",
            brief: "Summarize runner usage",
            acceptanceCriteria: null,
            repository: "acme/platform",
            mode: "plan",
          },
        ],
      },
      "/api/work/schedules": {
        schedules: [
          {
            id: "schedule-1",
            title: "Review weekly repository usage",
            frequency: "weekly",
            localTime: "09:00",
            timeZone: "America/New_York",
            state: "active",
            nextOccurrence: Date.parse("2026-10-12T13:00:00Z"),
            failureReason: null,
          },
        ],
      },
    },
    act: async (page: Page) => {
      await page.locator('#new-work summary, [data-panel-open="new-work-panel"]').first().click();
      await page.locator('[data-schedule-action="create"]').scrollIntoViewIfNeeded();
    },
  },
  { name: "new-work", path: "/issues", api, act: async (page) => await fillIn(page) },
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
