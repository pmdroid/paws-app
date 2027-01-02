import { expect, type Page } from "@playwright/test";
import { CODE_NEEDS_REPOSITORY } from "../../src/core";
import { emptyOverview } from "../../src/dashboard/src/live/overview";
import type { FolderList, PickerFolder } from "../../src/dashboard/src/client/folder-picker";
import { WORK_FILE_TYPES_TEXT } from "../../src/work-files";
import { issuesApi } from "./issues";
import { SCREEN_NOW, type Screen } from "./screen";

const api = issuesApi();
const megabyte = 1024 * 1024;

const pickerFolder = (name: string, more: Partial<PickerFolder> = {}): PickerFolder => ({
  name,
  path: `/home/ada/projects/${name}`,
  open: true,
  git: false,
  refusal: null,
  added: false,
  ...more,
});

const pickerFolders: FolderList = {
  folder: pickerFolder("projects", { path: "/home/ada/projects" }),
  parent: "/home/ada",
  folders: [
    pickerFolder("archive", {
      refusal: "This is on a network or shared disk. Open it to see if it is a Git folder.",
    }),
    pickerFolder("bird-counter", { git: true, added: true }),
    pickerFolder("garden-planner", { git: true }),
    pickerFolder("photos"),
    pickerFolder("recipes", { git: true }),
    pickerFolder("recipes-next", {
      git: true,
      refusal:
        "The Git data of this folder is in another folder. Choose the main folder of the repository.",
    }),
  ],
  more: false,
};

const WIDGET_TRACKER = {
  source: "widget-board",
  label: "Widget Board",
  hint: "Enter an issue key or paste the link to an issue or a comment.",
  example: "WID-12",
};

async function openIssueStart(page: Page): Promise<void> {
  await page.locator('[data-panel-open="issue-start-panel"]').first().click();
  await expect(page.locator('#issue-start [name="target"]')).toBeVisible();
}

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
    path: "/issues?view=list",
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
  {
    name: "issue-start",
    path: "/issues?view=list",
    widths: [1440, 1024, 390],
    api: { ...api, "/api/issue-starts": { trackers: [WIDGET_TRACKER] } },
    act: openIssueStart,
  },
  {
    name: "issue-start-trackers",
    path: "/issues?view=list",
    api: {
      ...api,
      "/api/issue-starts": {
        trackers: [
          WIDGET_TRACKER,
          {
            source: "garden-notes",
            label: "Garden Notes",
            hint: "Enter the number of a note.",
            example: "note 24",
          },
        ],
      },
    },
    act: openIssueStart,
  },
  { name: "new-work", path: "/issues?view=list", api, act: async (page) => await fillIn(page) },
  {
    name: "new-work-local",
    path: "/issues",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/setup": {
        role: "admin",
        local: true,
        codeHost: false,
        issueVms: false,
        issueVmAllowance: true,
        vmProviders: ["host"],
        agent: false,
        delegated: false,
      },
      "/api/overview": { ...emptyOverview(), generatedAt: SCREEN_NOW },
      "/api/work": {
        canStart: true,
        repositories: [],
        local: {
          codeRefusal: CODE_NEEDS_REPOSITORY,
          missing: ["agent", "machine"],
          empty: true,
          folders: [],
        },
      },
    },
    act: async (page) => {
      await expect(page.locator('#new-work [name="title"]')).toBeVisible();
    },
  },
  {
    name: "new-work-local-folders",
    path: "/issues",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/setup": {
        role: "admin",
        local: true,
        codeHost: false,
        issueVms: false,
        issueVmAllowance: true,
        vmProviders: ["host"],
        agent: false,
        delegated: false,
      },
      "/api/overview": { ...emptyOverview(), generatedAt: SCREEN_NOW },
      "/api/work": {
        canStart: true,
        repositories: [],
        local: {
          codeRefusal: null,
          missing: [],
          empty: true,
          folders: [
            { id: "local:01MAS1AN6PFM13C1SRYKEESW02", name: "bird-counter", branch: "main" },
            { id: "local:01MAS1AN6PFM13C1SRYKEESW03", name: "recipes", branch: "master" },
          ],
        },
      },
    },
    act: async (page) => {
      await expect(page.locator("[data-local-folder]")).toHaveCount(2);
      await page.locator("[data-new-work-folders]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "new-work-local-folder-picker",
    path: "/issues",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/setup": {
        role: "admin",
        local: true,
        codeHost: false,
        issueVms: false,
        issueVmAllowance: true,
        vmProviders: ["host"],
        agent: false,
        delegated: false,
      },
      "/api/overview": { ...emptyOverview(), generatedAt: SCREEN_NOW },
      "/api/work": {
        canStart: true,
        repositories: [],
        local: {
          codeRefusal: null,
          missing: [],
          empty: true,
          folders: [
            { id: "local:01MAS1AN6PFM13C1SRYKEESW02", name: "bird-counter", branch: "main" },
          ],
        },
      },
    },
    act: async (page) => {
      // Why: The list of folders is a POST, and the made-up answers of a screen only cover GET.
      await page.route(
        "**/api/local-repositories/browse",
        async (route) => await route.fulfill({ json: pickerFolders }),
      );
      await page.locator('[data-folder-action="browse"]').click();
      await expect(page.locator("[data-folder-row]")).toHaveCount(6);
      await page.locator('[data-folder-action="add"]').scrollIntoViewIfNeeded();
    },
  },
  {
    name: "new-work-proposals",
    path: "/issues",
    api: {
      ...api,
      "/api/work/proposals": {
        proposals: [
          {
            itemId: "proposal-1",
            key: "PAWS-1",
            title: "Refresh documentation links",
            brief: "Check docs",
            version: 0,
            repository: "acme/web",
            proposedPriority: "low",
            proposedByName: "Aisha Khan",
          },
          {
            itemId: "proposal-2",
            key: "PAWS-2",
            title: "Fix missing audit events",
            brief: "Check audit",
            version: 0,
            repository: "acme/platform",
            proposedPriority: "high",
            proposedByName: "Jordan Lee",
          },
          {
            itemId: "proposal-3",
            key: "PAWS-3",
            title: "Review dashboard loading states",
            brief: "Review loading",
            version: 0,
            repository: "acme/web",
            proposedPriority: "normal",
            proposedByName: "Aisha Khan",
          },
        ],
      },
    },
    act: async (page) => {
      await page.getByRole("button", { name: "Edit backlog item PAWS-2" }).click();
      await expect(page.locator("[data-backlog-edit]")).toContainText("Editing PAWS-2");
    },
  },
  {
    name: "new-work-recovered-draft",
    path: "/issues?view=list",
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
    name: "new-work-template",
    path: "/issues?view=list",
    api: {
      ...api,
      "/api/work": {
        canStart: true,
        repositories: ["acme/platform", "acme/web"],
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
          },
        ],
      },
    },
    act: async (page) => {
      await page.locator('#new-work summary, [data-panel-open="new-work-panel"]').first().click();
      await page.locator('[data-template-action="reuse"]').click();
      await expect(page.locator('[name="title"]')).toHaveValue("Review weekly repository usage");
    },
  },
  {
    name: "new-work-error",
    path: "/issues?view=list",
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
