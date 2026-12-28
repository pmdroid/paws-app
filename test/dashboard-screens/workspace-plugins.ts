import type { Page } from "@playwright/test";
import { boatVmDefinition } from "../../packages/plugin-boat/src/plugin";
import { exeDevVmDefinition } from "../../packages/plugin-exe-dev/src/plugin";
import { hetznerVmDefinition } from "../../packages/plugin-hetzner/src/plugin";
import { tailscaleDefinition } from "../../packages/plugin-tailscale/src/plugin";
import type { PluginSettingsDeclaration } from "../../src/plugins";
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
        allow: { type: "boolean", title: "Make new VMs here" },
        count: { type: "integer", minimum: 1 },
        region: { type: "string", enum: ["Europe", "USA"] },
      },
    },
    defaults: { allow: true, count: 2, region: "Europe" },
    repoOverrideKeys: ["count"],
  },
} as const;
const connected = (settings: PluginSettingsDeclaration, version: number) => ({
  canCheck: true,
  bindings: (settings.secrets ?? []).map(({ id, label, help }) => ({ id, label, help, version })),
});
const boatEntry = pluginEntry(
  { id: "boat", label: "Boat", settings: boatVmDefinition.settings! },
  { ...connected(boatVmDefinition.settings!, 1), workspace: { snapshot: "runner-base-12" } },
);
const exeDevEntry = pluginEntry(
  { id: "exe-dev", label: "exe.dev", settings: exeDevVmDefinition.settings! },
  connected(exeDevVmDefinition.settings!, 0),
);
const tailscaleEntry = pluginEntry(
  { id: "tailscale", label: "Tailscale", settings: tailscaleDefinition.settings! },
  { ...connected(tailscaleDefinition.settings!, 1), id: "network:tailscale" },
);
const hetznerEntry = pluginEntry(
  { id: "hetzner", label: "Hetzner Cloud", settings: hetznerVmDefinition.settings! },
  { secrets: hetznerVmDefinition.settings!.secrets },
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
  admin: true,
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
    ...listed,
  ],
};
const api = {
  ...statusApi(),
  [PACKAGES]: packages,
  "/api/settings/restart": RESTART,
  [LIST]: list,
  [`${LIST}?health=1`]: { health },
  [`${LIST}?log=${encodeURIComponent("vm-provider:sample")}`]: {
    log: [
      entry(3, "settings.plugins", "Updated settings of vm-provider:sample", 2),
      entry(2, "settings.plugins", "Saved credential for vm-provider:sample access", 26),
      entry(1, "plugin.installed", "@acme/paws-sample@1.0.0", 27),
    ],
  },
  [`${LIST}?log=${encodeURIComponent("agent-provider:quill")}`]: {
    log: [entry(4, "plugin.installed", "paws-quill@2.0.0", 1)],
  },
};
const member = {
  ...api,
  "/api/auth/session": {
    role: "member",
    signIn: "github",
    workspaceId: "workspace",
    userId: "jonas",
    csrfToken: "",
    user: { name: "Jonas Weber", email: "jonas@example.com" },
    workspaces: [{ id: "workspace", name: "Acme", role: "member" }],
    setup: { repositories: 2, complete: true },
  },
  [PACKAGES]: { ...packages, canInstall: false },
  [LIST]: {
    ...list,
    admin: false,
    entries: list.entries.map((plugin) => ({ ...plugin, canEdit: false, reason: undefined })),
  },
};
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

const own = [
  ["boat", "Boat", "vm-provider"],
  ["jira", "Jira", "issue-provider"],
  ["claude", "Claude", "agent-provider"],
  ["codex", "Codex", "agent-provider"],
] as const;
const local = {
  ...api,
  [LIST]: { admin: true, entries: [] },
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
    })),
  },
};

export default [
  {
    name: "workspace-plugin-packages",
    path,
    widths: [1440, 1024, 390],
    api,
    ready: "#plugin-package-name",
  },
  {
    name: "workspace-plugin-manage",
    path,
    widths: [1440, 390],
    api,
    ready: "#plugin-package-name",
    act: manage,
  },
  {
    name: "workspace-plugin-packages-member",
    path,
    widths: [1440, 390],
    api: member,
    ready: "[data-plugin-group]",
  },
  {
    name: "workspace-plugin-list-error",
    path,
    api: { ...api, [LIST]: { error: "The database didn’t answer." } },
    status: { [LIST]: 503 },
    ready: "#plugin-package-name",
  },
  {
    name: "workspace-plugin-restart",
    path,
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
    path,
    widths: [1440, 390],
    api: local,
    ready: "#plugin-package-name",
  },
  {
    name: "workspace-plugin-update",
    path,
    api,
    ready: "#plugin-package-name",
    act: checkUpdate,
  },
  {
    name: "workspace-plugin-file",
    path,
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
    name: "workspace-plugin-log",
    path: pageOf("sample"),
    ready: "#plugin-page [aria-label=Count]",
    api,
    act: toLog,
  },
  {
    name: "workspace-plugin-member",
    path: pageOf("sample"),
    widths: [1440, 390],
    ready: "[data-plugin-value=count]",
    api: member,
  },
  {
    name: "workspace-plugin-stopped",
    path: `${path}/agent-provider/quill`,
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Folder]",
    api,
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
] satisfies Screen[];
