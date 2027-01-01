import type { Page } from "@playwright/test";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const DEBUG = "/api/settings/issue-vm/debug";
const path = "/workspace/virtual-machines";
const api = { ...statusApi(), [DEBUG]: { enabled: true, tracker: "Example Tracker" } };
const now = Date.parse(SCREEN_NOW);
const issue = {
  identifier: "TEST-123",
  url: "https://issues.example.test/TEST-123",
  tracker: "Example Tracker",
};

const ready = '[data-vm-tab="test-vm"]';
const showTest = async (page: Page) => {
  await page.locator(ready).click();
  await page.locator("#test-vm").scrollIntoViewIfNeeded();
};

async function check(page: Page, status: number, json: unknown): Promise<void> {
  await showTest(page);
  await page.route(`**${DEBUG}`, (route) => route.fulfill({ status, json }));
  await page.locator("#issue-vm-test-identifier").fill("TEST-123");
  await page.locator('[data-vm-debug] button[type="submit"]').click();
}

export default [
  {
    name: "workspace-vm-test",
    path,
    api,
    ready,
    widths: [1440, 390],
    act: async (page) => {
      await showTest(page);
      await page.locator("#issue-vm-test-identifier").waitFor();
    },
  },
  {
    name: "workspace-vm-test-result",
    path,
    api,
    ready,
    act: async (page) =>
      await check(page, 200, {
        ...issue,
        delegated: true,
        pawsUrl: "/dashboard/issues/TEST-123",
        sessionStartedAt: now - 4 * 60_000,
        phase: {
          phase: "connecting",
          provider: "hetzner",
          since: now - 40_000,
          detail: "Waiting for the runner's first heartbeat",
        },
      }),
  },
  {
    name: "workspace-vm-test-not-delegated",
    path,
    api,
    ready,
    act: async (page) => await check(page, 200, { ...issue, delegated: false }),
  },
  {
    name: "workspace-vm-test-error",
    path,
    api,
    ready,
    act: async (page) =>
      await check(page, 404, {
        error: "Issue not found in the configured Example Tracker test project.",
      }),
  },
  {
    name: "workspace-vm-test-off",
    path,
    ready,
    api: {
      ...api,
      [DEBUG]: {
        enabled: false,
        missing:
          "No connected tracker has test issues for the configured account. Connect one in Settings.",
      },
    },
    act: async (page) => {
      await showTest(page);
      await page.locator('#test-vm .ds-status:has-text("No connected tracker")').waitFor();
    },
  },
] satisfies Screen[];
