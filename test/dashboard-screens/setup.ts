import { emptyOverview } from "../../src/dashboard/src/live/overview";
import type { SetupResponse } from "../../src/dashboard/src/contract";
import { fullStatusFixture, mergeQueueOf } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const api = statusApi();
const overview = { ...emptyOverview(), generatedAt: SCREEN_NOW };

const setup: SetupResponse = {
  helperKey: false,
  role: "admin",
  linear: true,
  workspace: "Acme",
  github: false,
  issueVms: false,
  issueVmAllowance: true,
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

export default [
  {
    name: "setup-overview",
    path: "/",
    api: { ...api, "/api/overview": overview, "/api/setup": setup },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-no-linear",
    path: "/",
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": { ...setup, linear: false, github: true },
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
      "/api/setup": { ...setup, linear: false, local: true },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-no-agents-file",
    path: "/",
    widths: [1440, 390],
    api: {
      ...api,
      "/api/overview": overview,
      "/api/setup": {
        ...setup,
        linear: false,
        local: true,
        agentsFile: {
          path: "/home/aisha/.paws/paws.yaml",
          problem: "Work without a repository takes its agents from this file.",
          example:
            "version: 1\nagents:\n  implementer:\n    agent: claude\n  reviewer:\n    agent: codex\n",
        },
      },
    },
    ready: "[data-setup-checklist] pre",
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
        linear: false,
        github: true,
        plugins: { codeHost: "missing", agent: "missing", place: "missing" },
      },
    },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-overview-member",
    path: "/",
    api: { ...api, "/api/setup": { ...setup, role: "member", issueVmAllowance: false } },
    ready: "[data-setup-checklist]",
  },
  {
    name: "setup-github-app",
    path: "/",
    api: { "/api/auth/session": session("admin"), "/api/workspaces/github-app": githubApp },
    ready: "#workspace-github-integration form",
  },
  {
    name: "setup-github-repositories",
    path: "/",
    api: {
      "/api/auth/session": session("admin"),
      ...repositories,
      "/api/workspaces/github-setup": catalog,
    },
    ready: "[data-repository-rows] table",
  },
  {
    name: "setup-member",
    path: "/",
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
