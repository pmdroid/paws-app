import type { Page } from "@playwright/test";
import { bundledAgents, sampleAgent } from "../installed-agents-fixture";
import { providerKey } from "../provider-key-fixture";
import { standaloneSession, statusApi, type Screen } from "./screen";

const now = "2026-10-07T20:15:00.000Z";
const at = (time: string) => Date.parse(time);
const minutesAgo = (minutes: number) => at(now) - minutes * 60_000;

const account = (
  id: string,
  agent: "claude" | "codex" | "grok" | "opencode" | "sample-agent",
  change: Record<string, unknown> = {},
) => ({
  id,
  agent,
  extraUsage: false,
  signingIn: false,
  credential: { refreshedAt: minutesAgo(40), runner: null },
  usage: null,
  ...change,
});

const claude = account("A1", "claude", {
  usage: {
    observedAt: minutesAgo(2),
    limits: [
      { window: "5-hour", usedPercent: 62, resetsAt: at("2026-10-07T22:35:00.000Z") },
      { window: "Weekly", usedPercent: 41, resetsAt: at("2026-10-09T20:35:00.000Z") },
    ],
  },
});
const codex = account("A2", "codex", {
  usage: {
    observedAt: minutesAgo(1),
    limits: [{ window: "5-hour", usedPercent: 12, resetsAt: at("2026-10-07T23:05:00.000Z") }],
  },
});

const signIn = { id: "google-ai-plan", label: "Google AI plan" };
const plan = account("A8", "opencode", {
  signIn,
  email: "aisha@example.test",
  noticeAccepted: true,
  allowance: { reached: true, resetsAt: at("2026-10-09T20:35:00.000Z"), recheckAt: null },
});

const states = [
  {
    ...claude,
    health: "expiring",
    credential: {
      refreshedAt: minutesAgo(40),
      runner: null,
      expiresAt: at("2026-10-12T09:00:00.000Z"),
    },
  },
  account("A4", "codex", {
    usage: {
      observedAt: minutesAgo(3),
      limits: [{ window: "Weekly", usedPercent: 100, resetsAt: at("2026-10-09T20:35:00.000Z") }],
    },
  }),
  plan,
];
const sample = account("A7", "sample-agent");
const providers = [
  providerKey("anthropic", "ready", ["Claude", "OpenCode"]),
  providerKey("openai", "missing", ["Codex", "OpenCode"]),
  providerKey("openrouter", "refused", ["Claude", "Codex", "OpenCode"]),
];
const api = (
  accounts: object[],
  canManage = true,
  agents: readonly { id: string }[] = bundledAgents,
  admin = canManage,
) => ({
  ...statusApi(),
  "/api/agents": { admin, agents },
  "/api/runners/agent-accounts": {
    canManage,
    admin,
    accounts,
    requirements: Object.fromEntries(
      agents.filter((a) => a.id === "claude" || a.id === "codex").map((a) => [a.id, "either"]),
    ),
    providers,
  },
});

const summaryApi = {
  "/api/settings/plugins": { entries: [] },
  "/api/mcp-connections": { connections: [] },
  "/api/settings/issue-vm/own-spend": {
    month: "2026-10",
    spentUsd: 1.73,
    monthlyLimitUsd: 150,
  },
  "/api/runners/issue-vms": { vms: [], allowance: { inUse: 1, limit: 2, grantEndsAt: null } },
};

const manage = (agent: string) => async (page: Page) => {
  const fold = page
    .locator(".acct-group details")
    .filter({ has: page.getByText(agent, { exact: true }).first() });
  if ((await fold.getAttribute("open")) === null) await fold.locator("summary").click();
  await page.getByRole("button", { name: `Manage ${agent}` }).click();
  await page.locator(".acct-item .acct-panel").waitFor();
};

const screen = {
  path: "/settings/agent-accounts",
  now,
  ready: ".acct-group summary",
  api: api([claude, codex]),
};

export default [
  { ...screen, name: "settings-agent-accounts" },
  {
    ...screen,
    name: "settings-agent-accounts-usage-help",
    act: async (page: Page) => {
      await page.locator('[data-account-id="A1"] [data-settings-help="usage"] button').hover();
      await page.locator('[data-account-id="A1"] [role="tooltip"]:visible').waitFor();
    },
    widths: [1440, 390],
  },
  {
    ...screen,
    name: "settings-agent-accounts-plugin-missing",
    widths: [1440, 390],
    api: api([claude, sample], true, bundledAgents.slice(1)),
  },
  {
    ...screen,
    name: "settings-agent-accounts-plugin",
    widths: [1440, 390],
    act: manage("Sample agent"),
    api: api([claude, codex, sample], true, [...bundledAgents, sampleAgent]),
  },
  ...[true, false].map((admin) => ({
    ...screen,
    name: `settings-agent-accounts-none${admin ? "" : "-member"}`,
    widths: [1440, 390],
    ready: ".account-summary",
    act: async (page: Page) => {
      await page.waitForURL("**/settings/account");
      if (await page.locator('a[href$="/settings/agent-accounts"]').count())
        throw new Error("Agent sign-in appeared without an installed coding agent.");
    },
    api: {
      ...api([], true, [], admin),
      ...summaryApi,
      "/api/auth/session": {
        ...standaloneSession,
        role: admin ? "admin" : "member",
        userId: admin ? "admin" : "member",
      },
      "/api/setup": {
        workspacePays: false,
        role: admin ? "admin" : "member",
        agent: false,
        issueVms: true,
      },
    },
  })),
  { ...screen, name: "settings-agent-accounts-manage", act: manage("Claude") },
  {
    ...screen,
    name: "settings-agent-accounts-sign-in",
    widths: [1440, 390],
    ready: "[data-sign-in-option]",
    api: api([]),
  },
  {
    ...screen,
    name: "settings-agent-accounts-browser",
    widths: [1440, 390],
    act: async (page) => {
      await page.locator("#personal-agent-opencode summary").click();
      await page.getByRole("button", { name: "Sign in to OpenCode with Google AI plan" }).click();
      await page.getByRole("button", { name: "I accept for this account" }).waitFor();
    },
    api: api([account("A6", "opencode", { credential: null })]),
  },
  { ...screen, name: "settings-agent-accounts-states", api: api(states), widths: [1440, 390] },
  {
    ...screen,
    name: "settings-agent-accounts-remove",
    act: async (page) => {
      await manage("Codex")(page);
      await page.locator('.acct-panel [data-account-action="remove"]').click();
      await page.locator('.acct-panel [role="alert"]').waitFor();
    },
  },
  {
    ...screen,
    name: "settings-agent-accounts-key",
    widths: [1440, 390],
    act: async (page) => {
      await page.getByRole("button", { name: "Replace the OpenRouter key" }).click();
      await page.locator("#provider-key-openrouter").waitFor();
    },
  },
  {
    ...screen,
    name: "settings-agent-accounts-member",
    api: api([claude, codex], false),
    widths: [1440, 390],
  },
  {
    ...screen,
    name: "settings-agent-accounts-workspace-pays",
    widths: [1440, 1024, 390],
    ready: ".account-summary",
    api: {
      ...api([claude, codex]),
      "/api/auth/session": { ...standaloneSession, workspacePays: true },
      "/api/setup": {
        workspacePays: true,
        role: "admin",
        codeHost: true,
        agent: true,
        issueVmAllowance: true,
        vmProviders: ["host"],
        issueVms: true,
        delegated: true,
      },
      ...summaryApi,
    },
  },
] satisfies Screen[];
