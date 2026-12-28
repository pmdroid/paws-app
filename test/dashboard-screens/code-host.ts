import { createGitHubCodeHost } from "../../packages/plugin-github/src/host";
import { codeHostGuide, settingsPart } from "../../src/plugins";
import { pluginEntry, SCREEN_NOW, standaloneSession, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const github = createGitHubCodeHost();
const settings = github.definition.settings!;

export const codeHost = codeHostGuide(github)!;
export const gitHubSession = { ...standaloneSession, codeHost };

type Status = { connected: boolean; facts: { name: string; text: string }[] };

/* Why: What the plugin says about itself, and what one person has set for themselves. */
export function gitHubEntry(status: Status = { connected: false, facts: [] }) {
  return pluginEntry(
    { id: "github", label: github.label, settings: settingsPart(settings, "workspace") },
    {
      id: codeHost.id,
      package: "@pmdroid/paws-plugin-github",
      member: {
        ...settingsPart(settings, "member"),
        revision: status.connected ? 1 : 0,
        values: status.connected ? { pullRequestsAsMember: true } : {},
        status,
        actions: settings.actions!.filter(
          ({ when }) => when !== (status.connected ? "disconnected" : "connected"),
        ),
      },
    },
  );
}

/* Why: GitHub as a running Paws answers for it. Every page that shows it starts from here. */
export const gitHubConnected = {
  "/api/workspaces/github-connect": {
    status: "connected",
    canManage: true,
    requiresSignIn: false,
    repositoryCount: 2,
    lastDelivery: { event: "check_suite", receivedAt: now - 240_000 },
  },
  "/api/workspaces/repository-setup": {
    signedIn: true,
    cached: true,
    installationId: "1",
    installations: [{ id: "1", account: "acme" }],
    repositories: [
      { repository: "acme/platform", private: true },
      { repository: "acme/web", private: true },
      { repository: "acme/docs", private: false },
      { repository: "acme/mobile", private: true },
    ],
    teams: [{ id: "workspace", name: "Acme", key: "" }],
    mappings: [
      { repository: "acme/platform", teamId: "workspace" },
      { repository: "acme/web", teamId: "workspace" },
    ],
    refreshedAt: now - 120_000,
  },
};

const api = {
  ...statusApi(),
  "/api/auth/session": gitHubSession,
  ...gitHubConnected,
  "/api/settings/plugins": { admin: true, entries: [gitHubEntry()] },
  "/api/settings/plugin-packages": { canInstall: true, available: [], plugins: [] },
};
const path = "/workspace/plugins/code-host/github";

export default [
  {
    name: "workspace-plugin-code-host",
    path,
    widths: [1440, 1024, 390],
    ready: "[data-repository-rows] table",
    api,
    async act(page) {
      await page.locator("[data-selection]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-code-host-access",
    path,
    widths: [1440, 390],
    ready: "[data-access]:not([hidden])",
    api: {
      ...api,
      "/api/workspaces/github-connect": {
        ...gitHubConnected["/api/workspaces/github-connect"],
        status: "needs_access",
        withoutAccess: [
          { repository: "acme/web", missingPermissions: ["Checks", "Pull requests"] },
        ],
      },
    },
    async act(page) {
      await page.locator("[data-access]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-code-host-offline",
    path,
    widths: [1440, 390],
    ready: "[data-saved-repositories]",
    api: {
      ...api,
      "/api/workspaces/github-connect": { error: "GitHub access could not be checked. Try again." },
      "/api/workspaces/repositories": {
        repositories: ["acme/platform", "acme/web"].map((repository) => ({
          repository,
          teamId: "workspace",
        })),
      },
    },
    status: { "/api/workspaces/github-connect": 503 },
    async act(page) {
      await page.locator("[data-saved-repositories]").scrollIntoViewIfNeeded();
    },
  },
] satisfies Screen[];
