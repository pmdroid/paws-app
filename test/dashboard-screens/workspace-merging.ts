import type { Page } from "@playwright/test";
import type { MergeSettingsView } from "../../src/dashboard/src/merge-settings";
import { fullStatusFixture, mergeQueueOf } from "../../src/dashboard/test/fixtures";
import { gitHubSession } from "./code-host";
import { standaloneSession, statusApi, type Screen } from "./screen";

const settings: MergeSettingsView = {
  default: { order: "queue", mainMoved: "ci" },
  parallel: 3,
  riskGate: { on: true },
  autoApproveHighRisk: false,
  ciFixAttempts: 3,
  overlapHold: true,
  conflictProneAfter: 2,
  conflictProneDays: 7,
  hotFiles: [
    {
      repository: "acme/platform",
      path: "src/billing/invoice-export.ts",
      conflicts: 4,
      items: ["ENG-118", "ENG-121"],
      holds: [{ held: "ENG-131", holder: "ENG-127" }],
    },
    {
      repository: "acme/platform",
      path: "src/server/routes/index.ts",
      conflicts: 5,
      items: ["ENG-109", "ENG-118"],
      held: false,
    },
    {
      repository: "acme/web",
      path: "src/db/drizzle-pg/meta/_journal.json",
      conflicts: 2,
      items: ["ENG-124"],
    },
  ],
};

const queue = mergeQueueOf(fullStatusFixture());
const [entry] = queue.entries;
const [issue] = queue.issues;
const lanes = [
  ["ENG-127", "Audit log export"],
  ["ENG-128", "Runner hardening"],
  ["ENG-129", "Billing"],
] as const;
const api = {
  ...statusApi(),
  "/api/auth/session": gitHubSession,
  "/api/settings/merging": settings,
  "/api/settings/pull-request-ready": { mode: "green_and_quiet", minutes: 10 },
  "/api/merge-queue": {
    ...queue,
    entries: lanes.map(([itemId], index) => ({ ...entry, itemId, position: index + 1 })),
    issues: lanes.map(([id, name]) => ({
      ...issue,
      id,
      owner: "Aisha Khan",
      project: { id: name, name },
    })),
  },
};

const path = "/workspace/merging";
const ready = "#merge-settings-form";
const open =
  (last: string, ...folds: string[]) =>
  async (page: Page) => {
    for (const fold of folds) await page.locator(`#${fold}-group > summary`).click();
    await page.locator(last).scrollIntoViewIfNeeded();
  };

export default [
  { name: "workspace-merging-rules", path, api, ready, act: open("#rule-suggestions") },
  { name: "workspace-merging", path, api, ready },
  {
    name: "workspace-merging-more",
    path,
    api,
    ready,
    act: open("#merge-pull-request-checks-group"),
  },
  {
    name: "workspace-merging-open",
    path,
    api,
    ready,
    act: open("#merge-hot-files-group", "merge-pull-request-checks"),
  },
  {
    name: "workspace-merging-files",
    path,
    api,
    ready,
    act: open("#merge-hot-files-group", "merge-hot-files"),
  },
  {
    name: "workspace-merging-no-code-host",
    path,
    widths: [1440, 390],
    api: { ...api, "/api/auth/session": { ...standaloneSession, codeHostMissing: true } },
    ready,
  },
] satisfies Screen[];
