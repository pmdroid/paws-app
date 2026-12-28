import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);

const LINEAR = {
  id: "issue-provider:linear",
  label: "Linear",
  version: "0.1.0",
  checkedAt: now - 120_000,
};
const GITHUB = {
  id: "code-host:github",
  label: "GitHub",
  version: "0.1.0",
  checkedAt: now - 120_000,
};
const TAILSCALE = {
  id: "network:tailscale",
  label: "Tailscale",
  version: "0.1.0",
  checkedAt: now - 3_600_000,
};
const PASSING = [
  { name: "git", ok: true, detail: "/usr/bin/git" },
  { name: "bun", ok: true, detail: "1.4.4" },
  { name: "home", ok: true, detail: "/home/paws/.paws" },
  { name: "repository", ok: true, detail: "acme/platform, acme/web" },
  { name: "public-url", ok: true, detail: "https://paws.example.com" },
  { name: "linear-client", ok: true, detail: "OAuth client from settings", plugin: LINEAR },
  {
    name: "linear-scopes",
    ok: true,
    detail: "read, write, app:assignable, app:mentionable",
    plugin: LINEAR,
  },
  { name: "linear-webhook", ok: true, detail: "secret configured (settings)", plugin: LINEAR },
  { name: "github-app", ok: true, detail: "app 123456", plugin: GITHUB },
  {
    name: "tailscale-check",
    label: "Setup check",
    ok: true,
    detail: "The OAuth client works.",
    plugin: TAILSCALE,
  },
  {
    name: "tailscale-tag_owners",
    label: "Tag owners",
    ok: true,
    warn: true,
    detail: "tag:paws-runner has no owner in the tailnet policy.",
    plugin: TAILSCALE,
  },
];
const WEBHOOK_MISSING = {
  name: "github-webhook",
  ok: false,
  detail: "no signed GitHub webhook delivery has arrived",
  fix: "Enable the GitHub App webhook at PAWS_PUBLIC_URL/webhooks/github with the webhook secret saved in Integrations and the Check runs, Check suites, Statuses, Pull requests, Pull request reviews, Pull request review comments, Issue comments and Merge groups events (docs/github-app.md).",
  plugin: GITHUB,
};

const jira = {
  source: "jira",
  label: "Jira",
  state: "connected",
  account: { id: "acme", name: "acme.atlassian.net" },
  connectedAt: now - 86_400_000,
  problem: null,
  webhookPath: "/webhooks/sources/jira",
  webhookUrl: "https://paws.example.com/webhooks/sources/jira",
  settings: {
    schema: {
      type: "object",
      required: ["site", "email", "apiToken", "startLabel"],
      properties: {
        site: {
          type: "string",
          title: "Jira site",
          description: "Your Jira Cloud site, such as acme or acme.atlassian.net.",
        },
        email: {
          type: "string",
          title: "Account email",
          description: "The email of the Jira account Paws acts as.",
        },
        apiToken: {
          type: "string",
          title: "API token",
          description: "An API token of that account, made at id.atlassian.com.",
          writeOnly: true,
        },
        startLabel: {
          type: "string",
          title: "Start label",
          description: "Adding this label to an issue asks Paws to start work on it.",
        },
        projects: {
          type: "string",
          title: "Projects",
          description:
            "Project keys to take work from, separated by commas. Empty takes every project.",
        },
      },
    },
    values: { site: "acme", email: "paws@example.com", startLabel: "paws", projects: "PLT, PRD" },
    secretsSet: ["apiToken"],
    problem: null,
  },
};

const api = {
  ...statusApi(),
  "/api/settings/doctor": { checks: [...PASSING, WEBHOOK_MISSING] },
  "/api/settings/issue-sources": { sources: [] },
  "/api/workspaces/github-app": {
    configured: true,
    canManage: true,
    appId: "123456",
    clientId: "Iv1.fixture",
    webhookUrl: "https://paws.example.com/webhooks/github",
    permissions: {},
    events: [],
  },
  "/api/workspaces/github-connect": null,
};

const connected = {
  ...api,
  "/api/settings/doctor": { checks: PASSING },
  "/api/workspaces/github-connect": {
    status: "connected",
    canManage: true,
    requiresSignIn: false,
    repositoryCount: 2,
    lastDelivery: { event: "check_suite", receivedAt: now - 240_000 },
  },
  "/api/workspaces/github-setup": {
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

const local = {
  "/api/auth/session": {
    mode: "local",
    signIn: null,
    role: "admin",
    userId: "owner",
    csrfToken: "",
    user: { name: "Owner", email: "owner@paws.invalid" },
    workspaceId: "workspace",
    workspaces: [{ id: "workspace", name: "Paws", role: "admin" }],
    setup: { repositories: 1, complete: true, local: true },
  },
  "/api/settings/doctor": {
    checks: [
      ...PASSING.slice(0, 3),
      { name: "workspace", ok: true, detail: "Paws" },
      {
        name: "linear-client",
        ok: true,
        detail: "OAuth client configured (settings)",
        plugin: LINEAR,
      },
      { name: "linear-webhook", ok: true, detail: "secret configured (settings)", plugin: LINEAR },
      {
        name: "github",
        ok: true,
        note: true,
        detail: "not connected; connect it in Settings › Integrations if you use it",
        plugin: GITHUB,
      },
    ],
  },
  "/api/settings/issue-sources": {
    sources: [
      {
        source: "linear",
        label: "Linear",
        state: "connected",
        account: { id: "acme", name: "Acme" },
        connectedAt: now - 86_400_000,
        problem: null,
        webhookPath: "/webhooks/issues/linear",
        webhookUrl: "https://agentbox.example.test/webhooks/issues/linear",
        settings: {
          schema: {
            type: "object",
            properties: {
              clientId: { type: "string", title: "OAuth client ID" },
              clientSecret: { type: "string", title: "OAuth client secret", writeOnly: true },
              webhookSecret: { type: "string", title: "Webhook signing secret", writeOnly: true },
            },
          },
          values: { clientId: "paws-example" },
          secretsSet: ["clientSecret", "webhookSecret"],
          problem: null,
        },
      },
    ],
  },
};

export default [
  {
    name: "workspace-integrations-local",
    path: "/workspace/integrations",
    api: {
      ...api,
      ...local,
      "/api/workspaces/github-app": {
        configured: false,
        canManage: true,
        webhookUrl: "https://agentbox.example.test/webhooks/github",
        permissions: {
          contents: "write",
          pull_requests: "write",
          checks: "write",
          issues: "write",
        },
        events: ["check_run", "check_suite", "status", "pull_request", "merge_group", "issues"],
      },
    },
  },
  {
    name: "workspace-github-issues-local",
    path: "/workspace/integrations",
    ready: "[data-issue-repository]",
    api: {
      ...connected,
      ...local,
      "/api/settings/doctor": connected["/api/settings/doctor"],
      "/api/settings/issue-sources": { sources: [] },
      "/api/settings/plugins": {
        admin: true,
        repositories: ["acme/platform", "acme/web"],
        githubIssues: ["acme/web"],
      },
    },
    async act(page) {
      await page.locator("[data-issue-repository]").last().scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-account-local",
    path: "/settings/account",
    api: {
      ...statusApi(),
      ...local,
      "/api/settings/issue-sources/identities": {
        sources: [{ source: "linear", label: "Linear", linked: false }],
      },
      "/api/workspaces/github-attribution": { configured: true, identity: null, version: 0 },
    },
  },
  {
    name: "workspace-github-issues",
    path: "/workspace/integrations",
    widths: [1440, 390],
    ready: "[data-issue-repository]",
    api: {
      ...connected,
      "/api/auth/session": {
        role: "admin",
        signIn: "github",
        workspaceId: "workspace",
        userId: "admin",
        csrfToken: "",
        user: { name: "Aisha Khan", email: "aisha@example.com" },
        workspaces: [{ id: "workspace", name: "Acme" }],
        setup: { repositories: 2, complete: true },
      },
      "/api/settings/plugins": {
        admin: true,
        repositories: ["acme/platform", "acme/web"],
        githubIssues: ["acme/web"],
      },
    },
    async act(page) {
      await page.locator("[data-issue-repository]").last().scrollIntoViewIfNeeded();
    },
  },

  { name: "workspace-integrations", path: "/workspace/integrations", api },
  {
    name: "workspace-integrations-connected",
    path: "/workspace/integrations",
    api: connected,
    async act(page) {
      await page.locator("[data-selection]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-integrations-source",
    path: "/workspace/integrations",
    api: { ...connected, "/api/settings/issue-sources": { sources: [jira] } },
  },
  {
    name: "workspace-integrations-source-removed",
    path: "/workspace/integrations",
    api: {
      ...connected,
      "/api/settings/issue-sources": {
        sources: [{ ...jira, problem: "Jira removed Paws. Disconnect and connect Jira again." }],
      },
    },
  },
  {
    name: "workspace-integrations-open",
    path: "/workspace/integrations",
    api,
    async act(page) {
      await page.locator("#doctor-checks summary").click();
      await page.locator('[data-rotation="github-webhook"] [data-rotate]').click();
      await page
        .locator('[data-rotation="github-webhook"] [data-rotation-cancel]')
        .scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-integrations-github-app",
    path: "/workspace/integrations",
    api: {
      ...api,
      "/api/workspaces/github-app": {
        configured: false,
        canManage: true,
        webhookUrl: "https://paws.example.com/webhooks/github",
        permissions: {
          contents: "write",
          pull_requests: "write",
          checks: "write",
          issues: "write",
        },
        events: ["check_run", "check_suite", "status", "pull_request", "merge_group"],
      },
    },
    async act(page) {
      await page.locator("[data-github-app-setup-toggle]").click();
      await page.locator('#workspace-github-app-setup [type="submit"]').scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-integrations-narrow",
    path: "/workspace/integrations",
    api: connected,
    widths: [390],
    async act(page) {
      await page.locator("[data-selection]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "setup-github",
    path: "/",
    ready: "[data-setup-screen]",
    api: {
      ...connected,
      "/api/auth/session": {
        userId: "aisha",
        role: "admin",
        user: { name: "Aisha Khan", email: "aisha@example.com" },
        workspaceId: "workspace",
        csrfToken: "fixture",
        workspaces: [{ id: "workspace", name: "Acme", role: "admin" }],
        setup: { complete: false },
      },
      "/api/workspaces/github-setup": {
        ...connected["/api/workspaces/github-setup"],
        cached: false,
        login: "aisha-khan",
        mappings: [],
      },
    },
  },
] satisfies Screen[];
