import type { Page } from "@playwright/test";
import { bundledAgents, sampleAgent } from "../installed-agents-fixture";
import { statusApi, type Screen } from "./screen";

const now = "2026-10-07T20:15:00.000Z";
const at = (time: string) => Date.parse(time);
const minutesAgo = (minutes: number) => at(now) - minutes * 60_000;

const account = (
  id: string,
  agent: "claude" | "codex" | "grok" | "opencode" | "sample-agent",
  label: string,
  change: Record<string, unknown> = {},
) => ({
  id,
  agent,
  label,
  extraUsage: false,
  signingIn: false,
  credential: { refreshedAt: minutesAgo(40), runner: null },
  usage: null,
  ...change,
});

const claude = account("A1", "claude", "Aisha · Max", {
  usage: {
    observedAt: minutesAgo(2),
    limits: [
      { window: "5-hour", usedPercent: 62, resetsAt: at("2026-10-07T22:35:00.000Z") },
      { window: "Weekly", usedPercent: 41, resetsAt: at("2026-10-09T20:35:00.000Z") },
    ],
  },
});
const codex = account("A2", "codex", "Aisha · Pro", {
  usage: {
    observedAt: minutesAgo(1),
    limits: [{ window: "5-hour", usedPercent: 12, resetsAt: at("2026-10-07T23:05:00.000Z") }],
  },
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
  account("A3", "claude", "Old laptop", { credential: null }),
  account("A4", "codex", "Team", {
    usage: {
      observedAt: minutesAgo(3),
      limits: [{ window: "Weekly", usedPercent: 100, resetsAt: at("2026-10-09T20:35:00.000Z") }],
    },
  }),
  account("A5", "codex", "Build keys", { oldKey: true }),
  account("A6", "opencode", "Shared", { credential: null }),
];
const signIn = { id: "google-ai-plan", label: "Google AI plan" };
const plan = account("A8", "opencode", "Aisha · Plan", {
  signIn,
  email: "aisha@example.test",
  noticeAccepted: true,
  allowance: { reached: true, resetsAt: at("2026-10-09T20:35:00.000Z"), recheckAt: null },
});
const sample = account("A7", "sample-agent", "Aisha · Token");
const provider = (name: string, label: string, state: string, agents: string[]) => ({
  name,
  label,
  saved: state !== "missing",
  state,
  agents,
});
const providers = [
  provider("anthropic", "Anthropic", "ready", ["Claude", "OpenCode"]),
  provider("openai", "OpenAI", "missing", ["Codex", "OpenCode"]),
  provider("openrouter", "OpenRouter", "refused", ["Claude", "Codex", "OpenCode"]),
];
const api = (
  accounts: object[],
  canManage = true,
  agents: readonly object[] = bundledAgents,
  admin = canManage,
) => ({
  ...statusApi(),
  "/api/agents": { admin, agents },
  "/api/runners/agent-accounts": {
    canManage,
    admin,
    accounts,
    providers,
  },
});

const manage = (label: string) => async (page: Page) => {
  await page.getByRole("button", { name: `Manage ${label}` }).click();
  await page.locator(".acct-item .acct-panel").waitFor();
};

const screen = {
  path: "/settings/agent-accounts",
  now,
  ready: "[data-account-id]",
  api: api([claude, codex]),
};

export default [
  { ...screen, name: "settings-agent-accounts" },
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
    act: manage("Aisha · Token"),
    api: api([claude, codex, sample], true, [...bundledAgents, sampleAgent]),
  },
  ...[true, false].map((admin) => ({
    ...screen,
    name: `settings-agent-accounts-none${admin ? "" : "-member"}`,
    widths: [1440, 390],
    ready: "[data-no-agent]",
    api: api([], true, [], admin),
  })),
  { ...screen, name: "settings-agent-accounts-manage", act: manage("Aisha · Max") },
  {
    ...screen,
    name: "settings-agent-accounts-add",
    act: (page) => page.locator("#agent-account-add > summary").click(),
  },
  {
    ...screen,
    name: "settings-agent-accounts-browser",
    widths: [1440, 390],
    act: async (page) => {
      await page.getByRole("button", { name: "Sign in with Google AI plan" }).click();
      await page.getByRole("button", { name: "I accept for this account" }).waitFor();
    },
    api: api([plan, account("A6", "opencode", "Shared", { credential: null })]),
  },
  { ...screen, name: "settings-agent-accounts-states", api: api(states), widths: [1440, 390] },
  {
    ...screen,
    name: "settings-agent-accounts-remove",
    act: async (page) => {
      await manage("Aisha · Pro")(page);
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
  { ...screen, name: "settings-agent-accounts-member", api: api([claude, codex], false) },
] satisfies Screen[];
