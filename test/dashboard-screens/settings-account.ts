import { statusApi, type Screen } from "./screen";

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

export default [
  { name: "settings-account", path: "/settings/account", api },
  {
    name: "settings-account-more",
    path: "/settings/account",
    api: linked,
    async act(page) {
      await page.getByRole("radio", { name: "Detailed" }).check({ force: true });
      await page.locator("#mcp-connections").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-account-connections",
    path: "/settings/account",
    api,
    async act(page) {
      await page.getByRole("button", { name: "Change approved repositories" }).click();
      await page.locator('[data-connection="old"]').scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-account-unlinked",
    path: "/settings/account",
    api: consent,
    widths: [1440, 500],
  },
] satisfies Screen[];
