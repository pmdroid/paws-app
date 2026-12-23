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
    name: "new-work-recovered-draft",
    path: "/issues",
    api,
    act: async (page) => {
      await fillIn(page);
      await page.reload();
      await page.locator('[data-panel-open="new-work-panel"]').first().click();
      const form = page.locator("#new-work");
      if ((await form.locator('[name="title"]').inputValue()) !== "Email a weekly usage summary")
        throw new Error("The private draft did not survive the page reload");
      if ((await form.locator('[name="file"]').inputValue()) !== "")
        throw new Error("An attachment unexpectedly survived the page reload");
      await form.locator("[data-new-work-discard]").waitFor();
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
