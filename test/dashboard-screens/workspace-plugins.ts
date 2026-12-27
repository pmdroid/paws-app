import type { Page } from "@playwright/test";
import { boatVmDefinition } from "../../packages/plugin-boat/src/plugin";
import { hetznerVmDefinition } from "../../packages/plugin-hetzner/src/plugin";
import { pluginEntry, statusApi, type Screen } from "./screen";
import { boat, hetzner, providers, rejected } from "./workspace-runner-vms";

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
  runnerCopy: false,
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
      runnerCopy: true,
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
const boatEntry = pluginEntry(
  { id: "boat", label: "Boat", settings: boatVmDefinition.settings! },
  { workspace: { snapshot: "runner-base-12" } },
);
const hetznerEntry = pluginEntry(
  { id: "hetzner", label: "Hetzner Cloud", settings: hetznerVmDefinition.settings! },
  { secrets: hetznerVmDefinition.settings!.secrets },
);
const api = {
  ...statusApi(),
  [PACKAGES]: packages,
  "/api/settings/restart": RESTART,
  "/api/settings/plugins": {
    admin: true,
    switches: {
      revision: 4,
      entries: [
        { id: "issue-provider:acme-tracker", label: "Acme Tracker", enabled: false },
        { id: "issue-provider:linear", label: "Linear", enabled: true },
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
      hetznerEntry,
    ],
  },
  "/api/settings/vm-providers": providers([boat, hetzner]),
};
const pageOf = (name: string) => `${path}/vm-provider/${name}`;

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
  "/api/settings/plugins": { admin: true, entries: [] },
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
    name: "workspace-plugin-boat",
    path: pageOf("boat"),
    widths: [1440, 390],
    ready: '[data-vm-provider="boat"]',
    api,
    act: (tab) => tab.locator("#runner-vm-details-boat").click(),
  },
  {
    name: "workspace-plugin-boat-rejected",
    path: pageOf("boat"),
    ready: '[data-vm-provider="boat"]',
    api: {
      ...api,
      "/api/settings/vm-providers": providers([
        { ...boat, status: { ...boat.status, check: rejected } },
      ]),
    },
    async act(tab) {
      await tab.locator("#runner-vm-details-boat").click();
      await tab.locator("#runner-vm-replace-boat").click();
    },
  },
  {
    name: "workspace-plugin-hetzner",
    path: pageOf("hetzner"),
    widths: [1440, 390],
    ready: "#plugin-page [aria-label=Location]",
    api,
  },
] satisfies Screen[];
