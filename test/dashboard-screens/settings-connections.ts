import { gitHubEntry } from "./code-host";
import { localSession, statusApi, type Screen } from "./screen";
import { beacon, jiraEntry, linearEntry } from "./workspace-plugins";

const PERSONAL = '[data-personal-plugin="code-host:github"] button';

const api = {
  ...statusApi(),
  "/api/settings/issue-sources/identities": {
    sources: [
      { source: "linear", label: "Linear", linked: true },
      { source: "jira", label: "Jira", linked: false },
    ],
  },
  "/api/settings/plugins": { entries: [linearEntry, jiraEntry, gitHubEntry()] },
  "/api/mcp-connections": {
    plugins: [{ address: "/requests/mcp-access", label: "MCP access", state: "running" }],
    connections: [
      {
        id: "laptop",
        address: "/requests/mcp-access",
        label: "Aisha's laptop",
        client: "Claude Code",
        scopes: ["paws:read", "paws:work:write"],
        repositories: null,
        startRepositories: ["acme/platform"],
        startableRepositories: ["acme/platform", "acme/web"],
        createdAt: "2026-09-22T09:40:00.000Z",
        expiresAt: "2026-12-22T09:40:00.000Z",
        lastUsedAt: "2026-10-09T21:52:00.000Z",
        revokedAt: null,
        state: "active",
      },
      {
        id: "old",
        address: "/requests/mcp-access",
        label: "Reporting script",
        client: null,
        scopes: ["paws:read"],
        repositories: ["acme/web"],
        createdAt: "2026-05-04T08:15:00.000Z",
        expiresAt: "2026-08-04T08:15:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
        state: "expired",
      },
    ],
  },
};

const linked = {
  ...api,
  "/api/settings/plugins": {
    entries: [
      linearEntry,
      gitHubEntry({
        connected: true,
        facts: [
          { name: "Linked account", text: "@aisha-khan" },
          { name: "Public name for credit", text: "Aisha Khan" },
          { name: "Pull requests as you", text: "On" },
        ],
      }),
    ],
  },
};

const local = {
  ...statusApi(),
  "/api/auth/session": localSession,
};

export default [
  {
    name: "settings-connections",
    path: "/settings/connections",
    api,
    ready: PERSONAL,
    widths: [1440, 1024, 390],
  },
  {
    name: "settings-connections-credit",
    path: "/settings/connections",
    api: linked,
    ready: PERSONAL,
    widths: [1440, 390],
    async act(page) {
      await page.getByRole("button", { name: "Unlink GitHub account" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-connections-access",
    path: "/settings/connections",
    api,
    widths: [1440, 390],
    ready: "#mcp-access-laptop",
    async act(page) {
      await page.locator("#mcp-access-laptop summary").click();
    },
  },
  {
    name: "settings-connections-mcp",
    path: "/settings/connections",
    api,
    async act(page) {
      await page.getByRole("button", { name: "Change approved repositories" }).click();
      await page.locator('[data-connection="old"]').scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-connections-unlinked",
    path: "/settings/connections",
    api,
    ready: PERSONAL,
    widths: [1440, 500],
    async act(page) {
      await page.getByRole("button", { name: "Link GitHub account" }).click();
      await page.getByRole("button", { name: "Cancel" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-connections-local",
    path: "/settings/connections",
    api: {
      ...local,
      "/api/settings/issue-sources/identities": {
        sources: [{ source: "jira", label: "Jira", linked: false }],
      },
      "/api/settings/plugins": { entries: [jiraEntry, gitHubEntry()] },
    },
  },
  {
    name: "settings-connections-none",
    path: "/settings/connections",
    api: {
      ...local,
      "/api/auth/session": { ...localSession, codeHostMissing: true },
      "/api/settings/issue-sources/identities": { sources: [] },
      "/api/settings/plugins": { entries: [] },
    },
    widths: [1440, 390],
  },
  {
    name: "settings-connections-plugin",
    path: "/settings/connections",
    api: { ...api, "/api/settings/plugins": { entries: [beacon] } },
    ready: "[data-personal-plugin] [aria-label=Language]",
    widths: [1440, 390],
  },
] satisfies Screen[];
