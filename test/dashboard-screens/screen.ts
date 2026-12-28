import type { Page } from "@playwright/test";
import type { PluginSettingsDeclaration } from "../../src/plugins";
import { bundledAgents } from "../installed-agents-fixture";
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
  name: string;
  path: string;
  /* Invariant: What each GET address answers, with its query or, for every query, without. The fixture server answers every address not listed. */
  api?: Record<string, unknown>;
  pictures?: Record<string, string>;
  /* Why: The status a listed GET address answers with instead of 200, such as 401 for a signed-out reader. */
  status?: Record<string, number>;
  now?: string;
  widths?: number[];
  ready?: string;
  /* Invariant: What a person does before the picture is taken, such as opening a row. */
  act?(page: Page): Promise<void>;
}

export async function showIssueView(page: Page, mode: "simple" | "detailed"): Promise<void> {
  const layout = page.locator(".issue-layout[data-issue-view]");
  await layout.waitFor();
  if ((await layout.getAttribute("data-issue-view")) !== mode)
    await page.locator(`#issue-view-toggle[data-action="issue-mode"][data-mode="${mode}"]`).click();
  await page
    .locator(`.issue-layout[data-issue-view="${mode}"]:not([data-issue-full="true"])`)
    .waitFor();
}

export const standaloneSession = {
  role: "admin",
  signIn: "github",
  workspaceId: "workspace",
  userId: "admin",
  csrfToken: "",
  user: { name: "Jamie Chen", email: "jamie@example.com" },
  workspaces: [{ id: "workspace", name: "Acme" }],
  setup: { repositories: 2, complete: true },
};

export const localSession = {
  mode: "local",
  signIn: null,
  role: "admin",
  userId: "owner",
  csrfToken: "",
  user: { name: "Owner", email: "owner@paws.invalid" },
  workspaceId: "workspace",
  workspaces: [{ id: "workspace", name: "Paws", role: "admin" }],
  setup: { repositories: 1, complete: true, local: true },
};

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

export function statusApi(full: FullStatus = fullStatusFixture()): Record<string, unknown> {
  const readers = questionReaders(full);
  return {
    "/api/agents": { admin: true, agents: bundledAgents },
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

/* Why: A plugin page draws what `/api/settings/plugins` answers, so its screens start from the settings the plugin declares. */
export function pluginEntry(
  { id, label, settings }: { id: string; label: string; settings: PluginSettingsDeclaration },
  own: Record<string, unknown> = {},
) {
  const defaults = settings.defaults ?? {};
  const workspace = { ...(own.workspace as Record<string, unknown> | undefined) };
  return {
    id: `vm-provider:${id}`,
    package: `@acme/paws-${id}`,
    version: "1.0.0",
    state: "running",
    runningVersion: "1.0.0",
    label,
    schemaVersion: settings.schemaVersion,
    schema: settings.schema,
    scope: settings.scope,
    fields: settings.fields,
    restartRequired: settings.restartRequired === true,
    repositoryKeys: [],
    canEdit: true,
    revision: 1,
    workspace,
    defaults,
    bindings: [],
    canCheck: false,
    ...own,
  };
}
