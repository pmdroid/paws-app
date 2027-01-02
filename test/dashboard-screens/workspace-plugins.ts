import type { Page } from "@playwright/test";
import { providerKey } from "../provider-key-fixture";
import { boatVmDefinition } from "../../packages/plugin-boat/src/plugin";
import { exeDevVmDefinition } from "../../packages/plugin-exe-dev/src/plugin";
import { hetznerVmDefinition } from "../../packages/plugin-hetzner/src/plugin";
import { tailscaleDefinition } from "../../packages/plugin-tailscale/src/plugin";
import { parquetExporter } from "../../packages/plugin-cost-export/src/plugin";
import { githubIssuesDefinition } from "../../packages/plugin-github-issues/src/plugin";
import { jiraIssueSourceDefinition } from "../../packages/plugin-jira/src/plugin";
import { linearSourceDefinition } from "../../packages/plugin-linear/src/linear/source";
import mcp from "../../packages/plugin-mcp/src/plugin";
import { settings as openTelemetry } from "../../packages/plugin-opentelemetry/src/settings";
import ruleSuggestions from "../../packages/plugin-rule-suggestions/src";
import type { Collection } from "../../src/probe-collector";
import {
  createFakeSettingsPlugin,
  settingsPart,
  type PluginDefinition,
  type PluginSettingsDeclaration,
} from "../../src/plugins";
import { pluginEntry, SCREEN_NOW, statusApi, type Screen } from "./screen";

const PACKAGES = "/api/settings/plugin-packages";
const RESTART = { refusal: null, instance: "one", live: ["one"], working: 2 };
const path = "/workspace/plugins";
const tracker = {
  package: "@acme/paws-tracker",
  version: "1.4.0",
  id: "acme-tracker",
  kind: "issue-provider",
  label: "Acme Tracker",
  needs: ["Network access to acme.example"],
  source: "npm",
  sha256: "0123456789abcdef".repeat(4),
  rebuildable: false,
  installedAt: 1,
  state: "running",
  problem: null,
};
const packages = {
  canInstall: true,
  moved: [
    {
      package: "@acme/paws-orbit",
      version: "1.0.0",
      id: "orbit",
      source: "npm",
      kind: "issue-provider",
      label: "Orbit",
    },
    ...["Fern", "Meadow"].map((label) => ({
      package: `@acme/paws-${label.toLowerCase()}`,
      version: "1.1.0",
      id: label.toLowerCase(),
      source: "npm",
      kind: "agent-provider",
      label,
    })),
  ],
  needsRestart: true,
  pluginsOff: false,
  available: [
    {
      package: "@acme/paws-lantern",
      version: "1.1.0",
      id: "lantern",
      source: "clone",
      kind: "agent-provider",
      label: "Lantern",
    },
  ],
  plugins: [
    tracker,
    {
      ...tracker,
      package: "paws-harbor",
      version: "0.3.0",
      id: "harbor",
      kind: "vm-provider",
      label: "Harbor",
      source: "file",
      state: "waiting_for_restart",
    },
    {
      ...tracker,
      package: "paws-quill",
      version: "2.0.0",
      id: "quill",
      kind: "agent-provider",
      label: "Quill",
      state: "failed",
      problem: "The plugin took too long to start.",
    },
    {
      ...tracker,
      package: "@pmdroid/paws-plugin-claude",
      version: "1.1.0",
      id: "claude",
      kind: "agent-provider",
      label: "Claude",
      source: "clone",
      rebuildable: true,
    },
    {
      ...tracker,
      package: "@pmdroid/paws-plugin-codex",
      version: "1.1.0",
      id: "codex",
      kind: "agent-provider",
      label: "Codex",
      state: "failed",
      problem: "The plugin took too long to start.",
    },
  ],
};
const sample = {
  id: "sample",
  label: "Sample Cloud",
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      properties: {
        allow: { type: "boolean", title: "Use spare capacity" },
        count: { type: "integer", minimum: 1 },
        region: { type: "string", enum: ["Europe", "USA"] },
      },
    },
    defaults: { allow: true, count: 2, region: "Europe" },
    repoOverrideKeys: ["count"],
  },
} as const;
const withKeys = (settings: PluginSettingsDeclaration, version: number) => ({
  canCheck: true,
  bindings: (settings.secrets ?? []).map(({ id, label, help }) => ({ id, label, help, version })),
});
const boatEntry = pluginEntry(
  { id: "boat", label: "Boat", settings: boatVmDefinition.settings! },
  { ...withKeys(boatVmDefinition.settings!, 1), workspace: { snapshot: "runner-base-12" } },
);
const exeDevEntry = pluginEntry(
  { id: "exe-dev", label: "exe.dev", settings: exeDevVmDefinition.settings! },
  withKeys(exeDevVmDefinition.settings!, 0),
);
const tailscaleEntry = pluginEntry(
  { id: "tailscale", label: "Tailscale", settings: tailscaleDefinition.settings! },
  { ...withKeys(tailscaleDefinition.settings!, 1), id: "network:tailscale" },
);
const hetznerEntry = pluginEntry(
  { id: "hetzner", label: "Hetzner Cloud", settings: hetznerVmDefinition.settings! },
  { secrets: hetznerVmDefinition.settings!.secrets },
);
/* Why: Draws a tracker's own page and its member's part under Connections from what its plugin declares. */
function trackerEntry(
  { name, settings }: PluginDefinition,
  label: string,
  own: {
    workspace: Record<string, unknown>;
    saved: readonly string[];
    facts: { name: string; text: string }[];
    webhook: string;
    connected: boolean;
    linked: boolean;
  },
) {
  const { actions = [], secrets = [], copy = [], links = [] } = settings!;
  const buttons = (member: boolean, connected: boolean) =>
    actions.filter(
      ({ scope, when }) =>
        (scope === "member") === member && when !== (connected ? "disconnected" : "connected"),
    );
  const addresses = {
    "webhook-url": own.webhook,
    "callback-url": `https://paws.example.com/api/settings/issue-sources/${name}/callback`,
  };
  return pluginEntry(
    { id: name, label, settings: settingsPart(settings!, "workspace") },
    {
      id: `issue-provider:${name}`,
      workspace: own.workspace,
      status: { connected: own.connected, facts: own.facts },
      bindings: secrets.map((slot) => ({ ...slot, version: own.saved.includes(slot.id) ? 1 : 0 })),
      actions: buttons(false, own.connected),
      links,
      copy: copy.map((entry) => ({ ...entry, value: addresses[entry.id] })),
      member: {
        ...settingsPart(settings!, "member"),
        revision: 0,
        values: {},
        status: { connected: own.linked, facts: [] },
        actions: buttons(true, own.linked),
      },
    },
  );
}
export const linearEntry = trackerEntry(linearSourceDefinition, "Linear", {
  workspace: { clientId: "paws-example", webhooks: true },
  saved: ["clientSecret", "webhookSecret"],
  facts: [{ name: "Account", text: "Acme" }],
  webhook: "https://paws.example.com/webhooks/issues/linear",
  connected: true,
  linked: true,
});
export const jiraEntry = trackerEntry(jiraIssueSourceDefinition, "Jira", {
  workspace: { site: "acme", email: "paws@example.com", startLabel: "paws", projects: "PLT, PRD" },
  saved: ["apiToken"],
  facts: [{ name: "Problem", text: "Jira could not connect: Jira refused the API token." }],
  webhook: "https://paws.example.com/webhooks/issues/jira",
  connected: false,
  linked: false,
});
const exportEntry = pluginEntry(
  { id: "parquet", label: "Cost export", settings: parquetExporter.definition.settings! },
  {
    id: "exporter:parquet",
    workspace: { enabled: true, days: 7 },
    actions: parquetExporter.definition.settings!.actions,
    status: {
      facts: [
        { name: "Daily, 2026-10-08", text: "Succeeded, 214 rows in 2 files" },
        { name: "Run now, 2026-10-01 to 2026-10-07", text: "Failed: Access denied" },
      ],
    },
  },
);
const openTelemetryEntry = pluginEntry(
  { id: "opentelemetry", label: "OpenTelemetry", settings: openTelemetry },
  {
    id: "exporter:opentelemetry",
    workspace: { enabled: true, endpoint: "https://otel.example.com", environment: "production" },
    bindings: openTelemetry.secrets!.map((slot) => ({ ...slot, version: 1 })),
    actions: openTelemetry.actions,
    presets: openTelemetry.presets,
    status: {
      facts: [
        { name: "Metrics", text: "Last sent at 2026-10-09 22:14 UTC" },
        { name: "Alerts and item updates", text: "Nothing sent yet" },
      ],
    },
  },
);
const server = {
  url: "https://notes.acme.example/mcp",
  tools: ["search", "read_note"],
  roles: ["implementer", "reviewer"],
};
const mcpEntry = pluginEntry(
  { id: "mcp", label: "MCP servers", settings: mcp().definition.settings! },
  {
    id: "extension:mcp",
    workspace: {
      servers: [
        { ...server, id: "notes" },
        { ...server, id: "wiki", url: "https://wiki.acme.example/mcp", tools: ["search"] },
      ],
    },
    bindings: ["notes", "wiki"].map((id, version) => ({
      id: `server-${id}`,
      label: `${id} API key`,
      help: "Paste a key or an op:// reference.",
      version,
    })),
    canCheck: true,
    servers: true,
  },
);
const rules = ruleSuggestions().definition;
const suggestions = pluginEntry(
  { id: rules.name, label: "Rule suggestions", settings: rules.settings! },
  {
    id: `agent-tool:${rules.name}`,
    package: `@pmdroid/paws-plugin-${rules.name}`,
    version: rules.implementationVersion,
    runningVersion: rules.implementationVersion,
    workspace: { enabled: true },
    probeFolders: [],
  },
);
const collection: Collection = {
  id: "rules-for-platform",
  revision: 1,
  main: "973caefacbb8127bfbd3cab3a9e93b717ad9f6ac",
  collectedAt: Date.parse(SCREEN_NOW) - 180_000,
  included: 7,
  omitted: 2,
  candidates: [
    {
      id: "api",
      summary: "Keep dashboard imports out of the API.",
      decidable: true,
      sources: [
        {
          source: "S1",
          kind: "doc",
          url: "docs/architecture.md#L3",
          quote: "The API must be independent of the dashboard.",
        },
      ],
      breaks: [],
    },
    {
      id: "storage",
      summary: "Limit database access to the storage module.",
      decidable: true,
      sources: [
        {
          source: "S4",
          kind: "doc",
          url: "AGENTS.md#L22",
          quote: "Keep data access in one place.",
        },
      ],
      breaks: [],
    },
  ],
};
const settings = createFakeSettingsPlugin("beacon").definition.settings!;
const buttons = (scope: "workspace" | "member", hidden: "connected" | "disconnected") =>
  settings.actions!.filter(
    (action) => (action.scope ?? "workspace") === scope && action.when !== hidden,
  );
/* Why: Uses every part that a plugin can declare, on its own page and under Connections. */
export const beacon = pluginEntry(
  { id: "beacon", label: "Beacon", settings: settingsPart(settings, "workspace") },
  {
    id: "extension:beacon",
    workspace: { region: "eu", team: "design" },
    status: { connected: true, facts: [{ name: "Workspace", text: "Acme" }] },
    bindings: settings.secrets!.map(({ id, label, input }, index) => ({
      id,
      label,
      input,
      version: index === 0 ? 1 : 0,
    })),
    actions: buttons("workspace", "disconnected"),
    presets: settings.presets,
    links: settings.links,
    copy: [
      { ...settings.copy![0], value: "https://paws.example/webhooks/events/workspace/beacon" },
      { ...settings.copy![1], value: null },
    ],
    member: {
      ...settingsPart(settings, "member"),
      revision: 1,
      values: { nickname: "Aisha" },
      status: { connected: false, facts: [] },
      actions: buttons("member", "connected"),
    },
    repository: {
      ...settingsPart(settings, "repository"),
      rows: [
        { repository: "acme/platform", revision: 1, values: { label: "ready", branch: "next" } },
        { repository: "acme/web", revision: 0, values: {} },
      ],
    },
  },
);
const githubIssues = githubIssuesDefinition.settings!;
const githubIssuesEntry = pluginEntry(
  {
    id: "github-issues",
    label: "GitHub Issues",
    settings: settingsPart(githubIssues, "workspace"),
  },
  {
    id: "issue-provider:github-issues",
    restartRequired: true,
    workspace: { startLabel: "paws" },
    repository: {
      ...settingsPart(githubIssues, "repository"),
      defaults: { ...githubIssues.defaults, startLabel: "paws" },
      rows: [
        {
          repository: "acme/platform",
          revision: 3,
          values: { takeIssues: true, startLabel: "ready", reviewLabel: "needs review" },
        },
        {
          repository: "acme/web",
          revision: 1,
          values: { takeIssues: true },
          note: "The connection to GitHub has changed. Paws takes no issues here until you check it again.",
          checkAgain: true,
        },
        {
          repository: "acme/docs",
          revision: 1,
          values: { takeIssues: true },
          note: "Starts after a restart.",
        },
        { repository: "acme/site", revision: 0, values: {} },
      ],
    },
  },
);
const FOLDER = {
  schemaVersion: 1,
  scope: "workspace",
  schema: {
    type: "object",
    properties: {
      folder: { type: "string", title: "Folder", description: "Where the notes are kept." },
    },
  },
  defaults: { folder: "notes" },
  repoOverrideKeys: [],
} as const;
const nothing = { ...FOLDER, schema: { type: "object", properties: {} }, defaults: {} } as const;
/* Why: Paws lists a plugin from its package, so one that doesn't run is on the list too. */
const listed = packages.plugins.map(({ id, kind, label, version, state, problem, ...from }) =>
  pluginEntry(
    { id, label, settings: id === "quill" ? FOLDER : nothing },
    {
      id: `${kind}:${id}`,
      package: from.package,
      version,
      state,
      reason: problem ?? undefined,
      runningVersion: state === "running" ? version : null,
      canCheck: false,
    },
  ),
);
const checkedAt = Date.parse(SCREEN_NOW) - 180_000;
const health = {
  "issue-provider:acme-tracker": { state: "working", checkedAt },
  "agent-provider:claude": {
    state: "attention",
    checkedAt,
    text: "No account yet. Work waits until a member signs in.",
  },
  "vm-provider:sample": { state: "working", checkedAt },
  "vm-provider:boat": { state: "working", checkedAt },
  "network:tailscale": { state: "working", checkedAt },
};
const entry = (id: number, action: string, subject: string, hours: number) => ({
  id,
  actorId: "aisha",
  actorName: "Aisha Khan",
  subject,
  action,
  createdAt: Date.parse(SCREEN_NOW) - hours * 3_600_000,
});
const LIST = "/api/settings/plugins";
const list = {
  switches: {
    revision: 4,
    entries: [
      { id: "issue-provider:acme-tracker", label: "Acme Tracker", enabled: false },
      { id: "agent-provider:claude", label: "Claude", enabled: true },
    ],
  },
  entries: [
    pluginEntry(sample, {
      workspace: { count: 3 },
      repositoryKeys: ["count"],
      bindings: [{ id: "access", label: "Access key", version: 1 }],
      canCheck: true,
    }),
    boatEntry,
    exeDevEntry,
    hetznerEntry,
    tailscaleEntry,
    linearEntry,
    jiraEntry,
    githubIssuesEntry,
    exportEntry,
    mcpEntry,
    openTelemetryEntry,
    beacon,
    ...listed,
  ],
};
const placesOf = (
  source: string,
  label: string,
  chosen: number | null,
  ...names: readonly string[]
) => {
  const places = names.map((name) => ({ id: name, name }));
  return {
    [`/api/settings/new-issue-place?source=${source}`]: {
      ...{ source, label, connection: `${source}-1`, revision: 4, places },
      ...{ chosen: chosen === null ? null : places[chosen]!, elsewhere: null },
    },
  };
};
const api = {
  ...statusApi(),
  [PACKAGES]: packages,
  ...placesOf("linear", "Linear", 0, "Platform", "Website"),
  ...placesOf("jira", "Jira", null, "Web (WEB)", "Billing (BILL)"),
  ...placesOf("github-issues", "GitHub Issues", 0, "acme/site"),
  "/api/settings/restart": RESTART,
  [LIST]: list,
  [`${LIST}?health=1`]: { health },
  [`${LIST}?log=${encodeURIComponent("vm-provider:sample")}`]: {
    log: [
      entry(3, "settings.plugins", "Updated settings of vm-provider:sample", 2),
      entry(2, "settings.plugins", 'Saved credential for vm-provider:sample "access"', 26),
      entry(1, "plugin.installed", "@acme/paws-sample@1.0.0", 27),
    ],
  },
  [`${LIST}?log=${encodeURIComponent("agent-provider:quill")}`]: {
    log: [entry(4, "plugin.installed", "paws-quill@2.0.0", 1)],
  },
};
const trackerPageOf = (name: string) => `${path}/issue-provider/${name}`;
const beaconPage = `${path}/extension/beacon`;
const pageOf = (name: string) => `${path}/vm-provider/${name}`;

const manage = async (page: Page) => {
  const fold = page.getByText("Update or remove", { exact: true });
  await fold.click();
  await fold.scrollIntoViewIfNeeded();
};
const toLog = (page: Page) =>
  page.getByText("Remove Sample Cloud", { exact: true }).scrollIntoViewIfNeeded();

async function checkUpdate(page: Page) {
  const { package: name, id, kind, label, needs } = tracker;
  const preview = { package: name, version: "1.5.0", id, kind, label, needs };
  await page.route(`**${PACKAGES}`, (route) => route.fulfill({ json: { preview } }));
  await page.fill("#plugin-package-name", name);
  await page.fill("#plugin-package-version", "1.5.0");
  await page.getByRole("button", { name: "Check package" }).click();
  await page.locator("[data-plugin-preview]").scrollIntoViewIfNeeded();
}

async function checkFile(page: Page) {
  const { package: name, version, id, kind, label, needs } = tracker;
  const preview = { package: name, version, id, kind, label, needs };
  await page.route(`**${PACKAGES}?preview=1`, (route) => route.fulfill({ json: { preview } }));
  await page.setInputFiles("#plugin-package-file", {
    name: "acme-paws-tracker-1.4.0.tgz",
    mimeType: "application/gzip",
    buffer: Buffer.from("a new build"),
  });
  await page.locator("[data-plugin-preview]").scrollIntoViewIfNeeded();
}

const PROVIDERS = [
  ["fern", "Fern Models", true, "clone"],
  ["meadow", "Meadow AI", false, "clone"],
  ["orchard", "Orchard", false, null],
].map(([id, label, installed, source]) => ({
  ...{ id, label, installed, source },
  package: `@acme/paws-${String(id)}`,
}));
const own = [
  ["boat", "Boat", "vm-provider"],
  ["jira", "Jira", "issue-provider"],
  ["claude", "Claude", "agent-provider"],
  ["codex", "Codex", "agent-provider"],
] as const;
const local = {
  ...api,
  [LIST]: { entries: [] },
  [PACKAGES]: {
    canInstall: true,
    needsRestart: false,
    pluginsOff: false,
    moved: [],
    plugins: [],
    available: own.map(([id, label, kind]) => ({
      package: `@pmdroid/paws-plugin-${id}`,
      version: "1.0.0",
      source: "clone",
      id,
      kind,
      label,
      ...(kind === "agent-provider" && { providers: PROVIDERS }),
    })),
  },
};

export default [
  {
    name: "workspace-plugin-packages",
    path,
    widths: [1440, 1024, 390],
    api,
    ready: ".plugin-search",
  },
  {
    name: "workspace-plugin-manage",
    path: path + "#packages",
    widths: [1440, 390],
    api,
    ready: "#plugin-package-name",
    act: manage,
  },
  {
    name: "workspace-plugin-list-error",
    path: path + "#packages",
    api: { ...api, [LIST]: { error: "The database didn’t answer." } },
    status: { [LIST]: 503 },
    ready: "#plugin-package-name",
  },
  {
    name: "workspace-plugin-restart",
    path: path + "#packages",
    widths: [1440, 390],
    api,
    ready: "#plugin-package-name",
    async act(tab) {
      await tab.getByRole("button", { name: "Restart Paws" }).click();
      await tab.getByRole("button", { name: "Restart now" }).waitFor();
    },
  },
  {
    name: "workspace-plugin-packages-local",
    path: path + "#packages",
    widths: [1440, 390],
    api: local,
    ready: "#plugin-package-name",
  },
  {
    name: "workspace-plugin-provider",
    path: path + "#packages",
    widths: [1440, 390],
    api: local,
    ready: "#plugin-package-name",
    async act(tab) {
      await tab.getByRole("button", { name: "Install Claude" }).click();
      await tab.locator("[data-provider-picker]").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-update",
    path: path + "#packages",
    api,
    ready: "#plugin-package-name",
    act: checkUpdate,
  },
  {
    name: "workspace-plugin-file",
    path: path + "#packages",
    widths: [1440, 390],
    api,
    ready: "#plugin-package-file",
    act: checkFile,
  },
  {
    name: "workspace-plugins",
    path: pageOf("sample"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Count]",
    api,
  },
  {
    name: "workspace-plugin-billing",
    path: path + "/inference-provider/anthropic",
    widths: [1440, 390],
    ready: "#plugin-status .provider-billing",
    api: {
      ...api,
      [LIST]: {
        entries: [
          pluginEntry(
            { id: "anthropic", label: "Anthropic", settings: nothing },
            {
              id: "inference-provider:anthropic",
              package: "@pmdroid/paws-plugin-anthropic",
            },
          ),
          pluginEntry(
            { id: "claude", label: "Claude", settings: nothing },
            {
              id: "agent-provider:claude",
              defaultProvider: {
                current: "anthropic",
                choices: [{ id: "anthropic", label: "Anthropic" }],
              },
            },
          ),
        ],
      },
      [LIST + "?log=" + encodeURIComponent("inference-provider:anthropic")]: { log: [] },
      "/api/runners/agent-accounts/payer": {
        payer: "member",
        machines: true,
        keys: [providerKey("anthropic", "missing", ["Claude"])],
      },
    },
    async act(page) {
      await page.locator(".provider-billing summary").click();
      await page.locator(".provider-billing .ds-setting").first().waitFor();
      await page.locator(".provider-billing").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-log",
    path: pageOf("sample"),
    ready: "#plugin-page [aria-label=Count]",
    api,
    act: toLog,
  },
  {
    name: "workspace-plugin-stopped",
    path: `${path}/agent-provider/quill`,
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Folder]",
    api,
  },
  {
    name: "workspace-plugin-turned-off",
    path: `${path}/agent-provider/quill`,
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Folder]",
    api: {
      ...api,
      [LIST]: {
        entries: [
          pluginEntry(
            { id: "quill", label: "Quill", settings: FOLDER },
            {
              id: "agent-provider:quill",
              package: "paws-quill",
              version: "2.0.0",
              state: "turned_off",
              reason:
                'Paws turned this version off on 2026-10-09 at 21:40 UTC, because it kept Paws from working for 30 seconds in "sessions.open". Install a fixed version, or turn this one on again.',
              runningVersion: null,
              canCheck: false,
            },
          ),
        ],
      },
    },
  },
  {
    name: "workspace-plugin-cost-export",
    path: `${path}/exporter/parquet`,
    widths: [1440, 390],
    ready: '#plugin-page [aria-label="Days for Run now"]',
    api,
  },
  {
    name: "workspace-plugin-mcp",
    path: `${path}/extension/mcp`,
    widths: [1440, 390],
    ready: "#plugin-page section[aria-label=Secrets]",
    api,
  },
  {
    name: "workspace-plugin-secret-help",
    path: `${path}/extension/mcp`,
    widths: [1440, 390],
    ready: '#plugin-page [data-settings-help="notes API key"]',
    async act(page) {
      const help = page.locator('#plugin-page [data-settings-help="notes API key"]');
      await help.getByRole("button").hover();
      await help.locator("[role=tooltip]:visible").waitFor();
    },
    api,
  },
  {
    name: "workspace-plugin-rule-suggestions",
    path: `${path}/agent-tool/${rules.name}`,
    widths: [1440, 390],
    ready: "#plugin-page section[aria-label=Settings]",
    api: {
      ...api,
      [LIST]: { entries: [suggestions], repositories: ["acme/platform"] },
      [`${LIST}?log=${encodeURIComponent(suggestions.id)}`]: { log: [] },
    },
    async act(tab) {
      // Why: The base dashboard shows ordinary repository access in place of the collection.
      if (await tab.locator("#plugin-page select[aria-label=Repository]").isVisible()) return;
      await tab.route("**/api/settings/probes/collect", (route) =>
        route.fulfill({ json: { message: "2 suggestions.", collection } }),
      );
      await tab.getByRole("combobox", { name: "Rules repository" }).selectOption("acme/platform");
      await tab.getByText("Sources (1)").first().click();
      await tab.getByRole("checkbox", { name: collection.candidates[0]!.summary }).check();
      await tab.getByRole("button", { name: "Keep selected rules" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-boat",
    path: pageOf("boat"),
    widths: [1440, 390],
    ready: '#plugin-page [aria-label="Boat API token"]',
    api,
  },
  {
    name: "workspace-plugin-boat-rejected",
    path: pageOf("boat"),
    ready: '#plugin-page [aria-label="Boat API token"]',
    api: {
      ...api,
      [`${LIST}?health=1`]: {
        health: {
          ...health,
          "vm-provider:boat": {
            state: "failing",
            checkedAt,
            text: "boat refused the key. Save a new one.",
          },
        },
      },
    },
  },
  {
    name: "workspace-plugin-exe-dev",
    path: pageOf("exe-dev"),
    widths: [1440, 390],
    ready: '#plugin-page [aria-label="exe.dev API token"]',
    api,
  },
  {
    name: "workspace-plugin-tailscale",
    path: `${path}/network/tailscale`,
    widths: [1440, 390],
    ready: "#plugin-page input[type=password]",
    api,
  },
  {
    name: "workspace-plugin-hetzner",
    path: pageOf("hetzner"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Location]",
    api,
  },
  {
    name: "workspace-plugin-linear",
    path: trackerPageOf("linear"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label='OAuth client ID']",
    api,
  },
  {
    name: "workspace-plugin-linear-session",
    path: trackerPageOf("linear"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label='Quiet minutes']",
    api: {
      ...api,
      [`${LIST}?health=1`]: {
        health: {
          ...health,
          "issue-provider:linear": {
            state: "failing",
            checkedAt,
            text: "Linear session webhooks aren't arriving; Paws is polling every minute",
            fix: "In Linear, open Settings > API > Applications > Paws and re-enable its webhook.",
          },
        },
      },
    },
    act: (tab) => tab.getByRole("spinbutton", { name: "Quiet minutes" }).scrollIntoViewIfNeeded(),
  },
  {
    name: "workspace-plugin-jira",
    path: trackerPageOf("jira"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label='Jira site']",
    api,
  },
  {
    name: "workspace-plugin-github-issues",
    path: trackerPageOf("github-issues"),
    widths: [1440, 390],
    ready: "#plugin-page [data-repository-value=takeIssues]",
    api,
    act: (tab) => tab.getByRole("button", { name: "Edit acme/site" }).scrollIntoViewIfNeeded(),
  },
  {
    name: "workspace-plugin-github-issues-edit",
    path: trackerPageOf("github-issues"),
    ready: "#plugin-page [data-repository-value=takeIssues]",
    api,
    async act(tab) {
      await tab.getByRole("button", { name: "Edit acme/site" }).click();
      await tab.getByRole("button", { name: "Cancel" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-opentelemetry",
    path: `${path}/exporter/opentelemetry`,
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Address]",
    api,
  },
  {
    name: "workspace-plugin-parts",
    path: beaconPage,
    widths: [1440, 1024, 390],
    ready: "#plugin-page [aria-label=Region]",
    api,
  },
  {
    name: "workspace-plugin-preset",
    path: beaconPage,
    ready: "#plugin-page [aria-label=Region]",
    api,
    async act(tab) {
      await tab.getByRole("combobox", { name: "Fill in for …" }).selectOption("us");
      await tab.getByRole("button", { name: "Save settings" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-repositories",
    path: beaconPage,
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Region]",
    api,
    async act(tab) {
      await tab.getByRole("button", { name: "Edit acme/platform" }).click();
      await tab.getByRole("button", { name: "Cancel" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-plugin-confirm",
    path: beaconPage,
    ready: "#plugin-page [aria-label=Region]",
    api,
    act: (tab) => tab.getByRole("button", { name: "Disconnect" }).click(),
  },
] satisfies Screen[];
