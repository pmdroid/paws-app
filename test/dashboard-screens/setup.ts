import { emptyOverview } from "../../src/dashboard/src/live/overview";
import type { SetupResponse } from "../../src/dashboard/src/contract";
import { fullStatusFixture, mergeQueueOf } from "../../src/dashboard/test/fixtures";
import { linearEntry } from "./workspace-plugins";
import { codeHost, gitHubConnected, gitHubEntry } from "./code-host";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const api = statusApi();
const overview = { ...emptyOverview(), generatedAt: SCREEN_NOW };

const setup: SetupResponse = {
  role: "admin",
  codeHost: false,
  issueVms: false,
  issueVmAllowance: true,
  vmProviders: ["host"],
  agent: false,
  delegated: false,
};

function session(role: "admin" | "member") {
  return {
    userId: "aisha",
    role,
    user: { name: "Aisha Khan", email: "aisha@example.com" },
    workspaceId: "workspace",
    csrfToken: "fixture",
    workspaces: [{ id: "workspace", name: "Acme", role }],
    signIn: "github",
    setup: { complete: false },
    codeHost,
  };
}

const githubApp = {
  configured: false,
  canManage: true,
  webhookUrl: "https://paws.example.com/webhooks/github",
  permissions: { contents: "write", pull_requests: "write", checks: "write", issues: "write" },
  events: ["check_run", "pull_request", "push"],
};

const repositories = {
  "/api/workspaces/github-app": { ...githubApp, configured: true },
  "/api/workspaces/github-connect": {
    status: "needs_repositories",
    canManage: true,
    requiresSignIn: false,
    installationUrl: "https://github.com/apps/paws-acme/installations/new",
  },
};

const catalog = {
  signedIn: true,
  login: "aisha-khan",
  installations: [{ id: "1", account: "acme" }],
  installationId: "1",
  repositories: [
    { repository: "acme/platform", private: true },
    { repository: "acme/web", private: true },
    { repository: "acme/docs", private: false },
    { repository: "acme/infra", private: true },
  ],
  teams: [{ id: "workspace", name: "Acme", key: "" }],
  mappings: [{ repository: "acme/platform", teamId: "workspace" }],
};

const signedOut = { "/api/auth/session": 401 };

function onboardingScreen(
  role: "admin" | "member",
  resumeAt: string,
  preset = "local",
  team = false,
): Screen {
  const isAdmin = role === "admin";
  return {
    name: "onboarding-" + role + "-" + resumeAt + (team ? "-team" : ""),
    path: "/",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": { ...setup, role, workspacePays: false },
      "/api/repositories": { repositories: ["acme/web"] },
      "/api/auth/session": {
        ...session(role),
        ...(!isAdmin && {
          user: { name: "Aisha Khan", email: "123+aisha-khan@users.noreply.github.com" },
        }),
        mode: !isAdmin || team ? "connected" : "local",
        onboarding: { revision: 1, preset, resumeAt, status: "active" },
      },
      "/api/settings/issue-sources/identities": { sources: [] },
      "/api/settings/plugins": { entries: isAdmin ? [gitHubEntry(), linearEntry] : [] },
      ...(isAdmin && {
        "/api/workspaces/github-app": githubApp,
        "/api/settings/plugin-packages": {
          available: [],
          moved: [],
          plugins: [],
          canInstall: true,
        },
        "/api/settings/vm-providers": { plugins: [] },
      }),
      "/api/runners/issue-vms": { allowance: { limit: 2, inUse: 0, grantEndsAt: null }, vms: [] },
    },
    ready:
      (resumeAt === "workflow"
        ? "dialog.paws-guide .ob-options"
        : preset !== "local"
          ? "dialog.paws-guide .setup-plugin"
          : "dialog.paws-guide[open] #guide-title") + ", [data-setup-screen]",
  };
}

export default [
  onboardingScreen("admin", "workflow"),
  onboardingScreen("admin", "host", "host"),
  onboardingScreen("admin", "tracker", "tracker"),
  onboardingScreen("admin", "tracker", "tracker", true),
  onboardingScreen("admin", "agents"),
  onboardingScreen("admin", "review"),
  onboardingScreen("member", "workspace"),
  onboardingScreen("member", "connections"),
  onboardingScreen("member", "review"),
  {
    name: "setup-overview",
    path: "/",
    api: { ...api, "/api/overview": overview, "/api/setup": setup },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-connected",
    path: "/",
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": { ...setup, codeHost: true },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-local",
    path: "/",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": { ...setup, local: true },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-no-plugins",
    path: "/",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": {
        ...setup,
        codeHost: true,
        plugins: { codeHost: "missing", agent: "missing", place: "missing" },
      },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-member",
    path: "/",
    api: {
      ...api,
      "/api/setup": { ...setup, role: "member", issueVmAllowance: false, vmProviders: ["host"] },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-github-app",
    path: "/",
    widths: [1440, 390],
    api: { "/api/auth/session": session("admin"), "/api/workspaces/github-app": githubApp },
    ready: "#workspace-github-integration form",
  },
  {
    name: "setup-github",
    path: "/",
    widths: [1440, 390],
    ready: "[data-setup-screen]",
    api: {
      ...api,
      ...gitHubConnected,
      "/api/auth/session": session("admin"),
      "/api/workspaces/github-app": { ...githubApp, configured: true },
      "/api/workspaces/repository-setup": {
        ...gitHubConnected["/api/workspaces/repository-setup"],
        cached: false,
        login: "aisha-khan",
        mappings: [],
      },
    },
  },
  {
    name: "setup-github-repositories",
    path: "/",
    widths: [1440, 390],
    api: {
      "/api/auth/session": session("admin"),
      ...repositories,
      "/api/workspaces/repository-setup": catalog,
    },
    ready: "[data-repository-rows] [name=mapping]",
  },
  {
    name: "setup-member",
    path: "/",
    widths: [1440, 390],
    api: { "/api/auth/session": session("member") },
    ready: "[data-setup-screen=member]",
  },
  {
    name: "sign-in-github",
    path: "/",
    api: {
      "/api/auth/session": { error: "Sign in to Paws.", configured: true, signIn: "github" },
    },
    status: signedOut,
    ready: ".login-panel",
  },
  {
    name: "sign-in-unconfigured",
    path: "/",
    api: {
      "/api/auth/session": { error: "Sign in to Paws.", configured: false, signIn: "github" },
    },
    status: signedOut,
    ready: ".login-panel",
  },
  {
    name: "load-error",
    path: "/merge-queue",
    api: { ...api, "/api/merge-queue": {} },
    ready: "#content [data-action=refresh]",
  },
  {
    name: "empty-list",
    path: "/merge-queue",
    api: {
      ...api,
      "/api/merge-queue": { ...mergeQueueOf(fullStatusFixture()), entries: [], history: [] },
    },
    ready: '#content .mq-empty[role="status"]:has-text("Nothing is waiting to merge.")',
  },
] satisfies Screen[];
