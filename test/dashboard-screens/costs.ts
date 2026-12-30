import type { Page } from "@playwright/test";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

interface CostTotals {
  agent: {
    costs: { currency: string; micros: number; estimatedMicros: number; includedMicros: number }[];
    totalTokens: number;
    turns: number;
    unreported: number;
  };
  runner: { micros: number };
  vm: { micros: number };
}
interface CostRow extends CostTotals {
  key: string | null;
  label?: string;
}

const USD = 1_000_000;
const DAYS = 30;
const TODAY = Date.parse(SCREEN_NOW.slice(0, 10));
const dayKey = (offset: number) => new Date(TODAY - offset * 86_400_000).toISOString().slice(0, 10);

const agentDollars = [
  38.42, 61.75, 54.1, 72.36, 47.9, 6.15, 3.4, 58.83, 66.2, 49.57, 43.08, 35.66, 0, 4.82, 41.3,
  52.94, 78.61, 63.12, 39.75, 2.1, 5.36, 33.48, 45.9, 57.27, 40.66, 29.84, 0, 3.95, 36.71, 27.5,
];

function amounts(agent: number, runner: number, vm: number, turns: number): CostTotals {
  const micros = Math.round(agent * USD);
  return {
    agent: {
      costs: micros
        ? [
            {
              currency: "USD",
              micros,
              estimatedMicros: Math.round(micros * 0.12),
              includedMicros: Math.round(micros * 0.7),
            },
          ]
        : [],
      totalTokens: Math.round(agent * 412_300),
      turns,
      unreported: Math.floor(turns / 40),
    },
    runner: { micros: Math.round(runner * USD) },
    vm: { micros: Math.round(vm * USD) },
  };
}

const days: CostRow[] = agentDollars.map((agent, offset) => ({
  key: dayKey(offset),
  ...amounts(agent, 5.93, Math.round(agent * 14) / 100, Math.round(agent * 1.7)),
}));

function sum(rows: CostRow[]): CostTotals {
  const add = (value: (row: CostRow) => number) => rows.reduce((all, row) => all + value(row), 0);
  const cost = (field: "micros" | "estimatedMicros" | "includedMicros") =>
    add(({ agent }) => agent.costs[0]?.[field] ?? 0);
  return {
    agent: {
      costs: [
        {
          currency: "USD",
          micros: cost("micros"),
          estimatedMicros: cost("estimatedMicros"),
          includedMicros: cost("includedMicros"),
        },
      ],
      totalTokens: add(({ agent }) => agent.totalTokens),
      turns: add(({ agent }) => agent.turns),
      unreported: add(({ agent }) => agent.unreported),
    },
    runner: { micros: add(({ runner }) => runner.micros) },
    vm: { micros: add(({ vm }) => vm.micros) },
  };
}

const total = sum(days);

const split = (rows: [Partial<CostRow> & { key: string | null }, number, number, number][]) =>
  rows.map(([row, agent, runner, vm]): CostRow => {
    const all = total.agent.costs[0]!.micros / USD;
    return {
      ...amounts(
        all * agent,
        (total.runner.micros / USD) * runner,
        (total.vm.micros / USD) * vm,
        Math.round(total.agent.turns * agent),
      ),
      ...row,
    };
  });

const models = split([
  [{ key: "claude-opus-5-5", label: "Claude Opus 5.5" }, 0.46, 0, 0],
  [{ key: "gpt-6.2-sol", label: "GPT-6.2 Sol" }, 0.27, 0, 0],
  [{ key: "claude-sonnet-5", label: "Claude Sonnet 5" }, 0.14, 0, 0],
  [{ key: "gemini-3.5-pro", label: "Gemini 3.5 Pro" }, 0.08, 0, 0],
  [{ key: "grok-5-code", label: "Grok 5 Code" }, 0.05, 0, 0],
  [{ key: null }, 0, 1, 1],
]);

const issues = split([
  [{ key: "ENG-118", label: "Stream audit log exports to object storage" }, 0.16, 0.08, 0.15],
  [{ key: "ENG-104", label: "Admin export UI" }, 0.13, 0.07, 0.12],
  [{ key: "ENG-121", label: "Retry webhook deliveries with backoff" }, 0.12, 0.06, 0.11],
  [{ key: "ENG-101", label: "Export job worker" }, 0.11, 0.06, 0.1],
  [{ key: "ENG-126", label: "Move the sign-in page to the new form components" }, 0.1, 0.05, 0.1],
  [{ key: "ENG-103", label: "Signed URL delivery" }, 0.09, 0.05, 0.09],
  [{ key: "ENG-115", label: "Cache repository permissions for a minute" }, 0.08, 0.04, 0.08],
  [{ key: "ENG-102", label: "CSV / JSON formatters" }, 0.07, 0.04, 0.07],
  [{ key: "ENG-109", label: "Show retention rules on the project page" }, 0.06, 0.03, 0.07],
  [{ key: "ENG-99", label: "Audit event schema v2" }, 0.05, 0.03, 0.06],
  [{ key: null }, 0.02, 0.03, 0.05],
  [{ key: "system" }, 0.01, 0.46, 0],
]);

const projects = split([
  [{ key: "audit", label: "Audit log export" }, 0.18, 0.09, 0.16],
  [{ key: "webhooks", label: "Webhook reliability" }, 0.09, 0.05, 0.08],
  [{ key: null }, 0.03, 0.02, 0.02],
]);
const costs = (group: string, extra = "") =>
  `/api/costs?group=${group}&from=${dayKey(DAYS - 1)}&to=${dayKey(0)}&billing=paid${extra}`;
const unusedRunnerTime = `/api/costs?from=${dayKey(DAYS - 1)}&to=${dayKey(0)}&billing=paid&group=kind&kind=unused+runner+time`;
const unused = {
  total: { ...sum([]), runner: { micros: Math.round(total.runner.micros * 0.46) } },
  entries: [],
};

const api = {
  ...statusApi(),
  [costs("day")]: { total, entries: days },
  "/api/costs": { total, entries: days },
  [costs("repository")]: {
    total,
    entries: split([
      [{ key: "acme/platform" }, 0.68, 0.6, 0.63],
      [{ key: "acme/web" }, 0.32, 0.4, 0.37],
    ]),
  },
  [costs("member")]: {
    total,
    entries: split([
      [{ key: "alex", label: "Alex Rivera" }, 0.68, 0.31, 0.63],
      [{ key: "micah", label: "Micah Bell" }, 0.32, 0.23, 0.37],
      [{ key: null }, 0, 0.46, 0],
    ]),
  },
  [costs("model")]: { total, entries: models },
  [costs("item")]: { total, entries: issues },
  [unusedRunnerTime]: unused,
  "/api/settings/cost-budget": { monthlyUsd: 500 },
  "/api/settings/alert-destinations": {
    adapters: {
      chat: {
        services: [
          { id: "slack", label: "Slack" },
          { id: "discord", label: "Discord" },
          { id: "teams", label: "Microsoft Teams" },
        ],
        webhook: {
          label: "Webhook address",
          hint: "Create an incoming webhook in the chat service. Paws never shows the address again.",
        },
      },
      email: {
        fields: [
          { name: "host", label: "Mail server", hint: "Paws only sends over TLS.", type: "text" },
          { name: "port", label: "Port", hint: "Usually 587 or 465.", type: "number" },
          { name: "user", label: "User name", type: "text" },
          {
            name: "password",
            label: "Password",
            hint: "Paws never shows it again.",
            type: "password",
          },
          { name: "sender", label: "Sender address", type: "email" },
          {
            name: "recipients",
            label: "Send to",
            hint: "Separate addresses with commas.",
            type: "text",
          },
        ],
      },
    },
    chat: {
      service: "slack",
      enabled: true,
      last: {
        status: "failed",
        error: "The chat service refused the message with status 404.",
        at: TODAY,
      },
    },
    email: {
      host: "smtp.example.com",
      port: 587,
      user: "paws@example.com",
      sender: "paws@example.com",
      recipients: ["ana@example.com", "ben@example.com"],
      enabled: true,
      last: { status: "sent", error: null, at: TODAY },
    },
  },
};

const nothing: CostTotals = {
  agent: { costs: [], totalTokens: 0, turns: 0, unreported: 0 },
  runner: { micros: 0 },
  vm: { micros: 0 },
};

const press = (name: string) => async (page: Page) => {
  await page.locator(".op-page, .costs-groups").first().waitFor();
  const choice = page.getByRole("combobox", { name: "Group by" });
  if ((await choice.isVisible()) || (await page.locator(".op-page").count()))
    await choice.selectOption({ label: name });
  else
    await page
      .getByRole("group", { name: "Group by" })
      .getByRole("button", { name, exact: true })
      .click();
};

const openSettings: Screen["act"] = async (page) => {
  await page
    .getByRole("tab", { name: "Settings" })
    .or(page.getByRole("button", { name: "Cost settings" }))
    .click();
  await page.getByRole("region", { name: "Prices" }).waitFor();
};
export default [
  { name: "costs", path: "/costs", api },
  { name: "costs-by-model", path: "/costs", api, act: press("Model") },
  { name: "costs-by-issue", path: "/costs", api, act: press("Issue") },
  {
    name: "costs-hover",
    path: "/costs",
    api,
    widths: [1440],
    async act(page) {
      await page.locator(".op-bars button, .costs-bars > div").nth(13).hover();
    },
  },
  {
    name: "costs-member",
    path: "/costs",
    api: {
      ...statusApi(),
      "/api/auth/session": {
        workspaceId: "workspace",
        userId: "member",
        role: "member",
        csrfToken: "fixture",
        user: { name: "Jonas Berg", email: "jonas@example.com" },
        workspaces: [{ id: "workspace", name: "Acme", role: "member" }],
        setup: { repositories: 2, complete: true },
      },
      [costs("day")]: { total: sum(projects), entries: days },
      "/api/costs": { total: sum(projects), entries: days },
      [costs("repository")]: {
        total: sum(projects),
        entries: [{ key: "acme/platform", ...sum(projects) }],
      },
      [costs("item")]: {
        total: sum(projects),
        entries: issues.filter((row) => row.key && row.key !== "system").slice(0, 2),
      },
      [costs("project")]: { total: sum(projects), entries: projects },
    },
    act: press("Project"),
  },
  {
    name: "costs-empty",
    path: "/costs",
    api: { ...statusApi(), "/api/costs": { total: nothing, entries: [] } },
  },
  { name: "costs-settings-tab", path: "/costs", api, act: openSettings },
  {
    name: "costs-missing-alerts",
    path: "/costs",
    api: {
      ...api,
      "/api/settings/alert-destinations": {
        adapters: { chat: null, email: null },
        chat: {
          service: "slack",
          enabled: true,
          last: { status: "queued", at: TODAY, error: null },
        },
        email: null,
      },
    },
    act: openSettings,
  },
] satisfies Screen[];
