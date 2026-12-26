import type { AgentModelCatalog, AgentSettings } from "../../src/dashboard/src/agent-settings";
import { bundledAgents } from "../installed-agents-fixture";
import { statusApi, type Screen } from "./screen";

const path = "/workspace/agents";
const source = (role: string) => ({ variable: `PAWS_DEFAULT_${role}_AGENT` });
const settings: AgentSettings = {
  workspaceChoice: {
    agents: [
      { id: "claude", label: "Claude", version: "1.0.0" },
      { id: "codex", label: "Codex", version: "1.0.0" },
      { id: "editor", label: "Editor", version: "1.2.0" },
    ],
    revision: "fixture",
    selected: { agent: "claude", model: "claude-opus-4-8", effort: "high" },
    reason: null,
  },
  defaults: {
    implementer: {
      agent: "claude",
      model: "claude-opus-4-8",
      effort: "high",
      source: source("IMPLEMENTER"),
      sources: Object.fromEntries(
        ["agent", "model", "effort"].map((field) => [
          field,
          {
            source: "environment",
            variable: `PAWS_DEFAULT_IMPLEMENTER_${field.toUpperCase()}`,
          },
        ]),
      ),
    },
    reviewer: {
      agent: "codex",
      model: "gpt-5.5",
      effort: "high",
      source: source("REVIEWER"),
      sources: { model: { source: "environment", variable: "PAWS_DEFAULT_REVIEWER_MODEL" } },
    },
  },
  presets: {},
  revision: "fixture",
};
const withPresets: AgentSettings = {
  ...settings,
  defaults: {
    ...settings.defaults,
    reviewerFallback: {
      agent: "opencode",
      model: null,
      source: source("REVIEWER_FALLBACK"),
    },
  },
  presets: {
    "Small changes": {
      implementer: { agent: "claude", model: "claude-sonnet-4-8", effort: "medium" },
      reviewer: { agent: "codex", model: "gpt-5.5", effort: "medium" },
    },
    Migrations: {
      implementer: { agent: "codex", model: "gpt-5.5", effort: "high" },
      reviewer: { agent: "claude", model: "claude-opus-4-8[1m]", effort: "high" },
    },
  },
};
const efforts = [
  { id: "low", name: "Low" },
  { id: "medium", name: "Medium" },
  { id: "high", name: "High" },
];
const catalogs: AgentModelCatalog[] = [
  {
    agent: "claude",
    updatedAt: 1,
    efforts,
    models: [
      { id: "claude-opus-4-8", name: "Opus 4.8", efforts },
      {
        id: "claude-opus-4-8[1m]",
        name: "Opus 4.8 · 1M context",
        longContext: true,
        efforts,
      },
      { id: "claude-sonnet-4-8", name: "Sonnet 4.8", efforts },
    ],
  },
  { agent: "codex", updatedAt: 1, efforts, models: [{ id: "gpt-5.5", name: "GPT-5.5", efforts }] },
];
const api = (
  body: AgentSettings,
  models: AgentModelCatalog[],
  agents: readonly object[] = bundledAgents,
) => ({
  ...statusApi(),
  "/api/agents": { admin: true, agents },
  "/api/settings/agents": body,
  "/api/settings/helpers": {
    revision: 1,
    provider: "anthropic",
    model: "claude-haiku-5-5",
    limit: 10000000,
    enabled: true,
    configured: true,
    status: "ready",
    used: 25400,
  },
  "/api/runners/models": { catalogs: models },
});
const ready = "#agent-settings-form";

export default [
  {
    name: "workspace-agents-helpers",
    path,
    ready: "#helper-form",
    api: api(settings, []),
    async act(page) {
      await page.locator("#helper-form").scrollIntoViewIfNeeded();
    },
  },
  { name: "workspace-agents", path, ready, api: api(settings, []) },
  {
    name: "workspace-agents-missing",
    path,
    ready,
    api: api(
      {
        ...settings,
        workspaceChoice: {
          ...settings.workspaceChoice!,
          selected: { agent: "retired", model: null },
          reason: "Agent not installed: retired",
        },
      },
      [],
    ),
  },
  {
    name: "workspace-agents-preset-missing",
    path,
    ready,
    widths: [1440, 390],
    api: api(withPresets, catalogs, bundledAgents.slice(1)),
    async act(page) {
      await page.locator("#preset-0-editor > summary").click();
      await page.locator("#preset-0-remove").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-agents-none",
    path,
    ready,
    widths: [1440, 390],
    api: api(
      {
        ...withPresets,
        workspaceChoice: { agents: [], selected: null, revision: "fixture", reason: null },
      },
      [],
      [],
    ),
  },
  { name: "workspace-agents-presets", path, ready, api: api(withPresets, catalogs) },
  {
    name: "workspace-agents-preset-open",
    path,
    ready,
    api: api(withPresets, catalogs),
    async act(page) {
      await page.locator("#preset-1-editor > summary").click();
      await page.locator("#preset-1-remove").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-agents-preset-error",
    path,
    ready,
    api: api(withPresets, catalogs),
    async act(page) {
      await page.locator("#preset-1-editor > summary").click();
      await page.locator("#preset-1-reviewer-agent").selectOption("codex");
      await page.locator("#preset-1-reviewer-model").selectOption("gpt-5.5");
      await page.locator("#agent-save").click();
    },
  },
] satisfies Screen[];
