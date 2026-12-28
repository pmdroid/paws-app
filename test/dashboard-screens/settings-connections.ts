import { localSession, statusApi, type Screen } from "./screen";
import { beacon } from "./workspace-plugins";

const api = {
  ...statusApi(),
  "/api/settings/issue-sources/identities": {
    sources: [{ source: "linear", label: "Linear", linked: true }],
  },
  "/api/workspaces/github-attribution": { configured: false, identity: null },
  "/api/settings/linear-session": {
    detail: null,
    workspaceDefault: "standard",
    mirrorQuestions: true,
  },
  "/api/mcp-connections": {
    connections: [
      {
        id: "laptop",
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
  "/api/workspaces/github-attribution": {
    configured: true,
    identity: { login: "aisha-khan" },
    pullRequestsAsMember: { available: true, enabled: true },
  },
};

const consent = {
  ...api,
  "/api/workspaces/github-attribution": {
    configured: true,
    identity: null,
    pullRequestsAsMember: { available: true, enabled: false },
  },
};

const local = {
  ...statusApi(),
  "/api/auth/session": localSession,
};

export default [
  { name: "settings-connections", path: "/settings/connections", api, widths: [1440, 1024, 390] },
  {
    name: "settings-connections-credit",
    path: "/settings/connections",
    api: linked,
    async act(page) {
      await page.locator("#mcp-connections").scrollIntoViewIfNeeded();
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
    api: consent,
    widths: [1440, 500],
  },
  {
    name: "settings-connections-local",
    path: "/settings/connections",
    api: {
      ...local,
      "/api/settings/issue-sources/identities": {
        sources: [{ source: "linear", label: "Linear", linked: false }],
      },
      "/api/workspaces/github-attribution": { configured: true, identity: null, version: 0 },
    },
  },
  {
    name: "settings-connections-none",
    path: "/settings/connections",
    api: {
      ...local,
      "/api/auth/session": { ...localSession, linearMissing: true, codeHostMissing: true },
      "/api/settings/issue-sources/identities": { sources: [] },
    },
    widths: [1440, 390],
  },
  {
    name: "settings-connections-plugin",
    path: "/settings/connections",
    api: { ...api, "/api/settings/plugins": { admin: true, entries: [beacon] } },
    ready: "[data-personal-plugin] [aria-label=Language]",
    widths: [1440, 390],
  },
] satisfies Screen[];
