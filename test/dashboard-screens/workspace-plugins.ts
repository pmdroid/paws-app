import type { Page } from "@playwright/test";
import { statusApi, type Screen } from "./screen";

const PACKAGES = "/api/settings/plugin-packages";
const path = "/workspace/plugins";
const tracker = {
  package: "@acme/paws-tracker",
  version: "1.4.0",
  id: "acme-tracker",
  kind: "issue-provider",
  label: "Acme Tracker",
  needs: ["Network access to acme.example"],
  source: "npm",
  installedAt: 1,
  state: "running",
  problem: null,
  bundledCopy: null,
};
const packages = {
  canInstall: true,
  moved: [
    {
      package: "@acme/paws-orbit",
      version: "1.0.0",
      id: "orbit",
      kind: "issue-provider",
      label: "Orbit",
      bundled: true,
    },
    ...["Fern", "Meadow"].map((label) => ({
      package: `@acme/paws-${label.toLowerCase()}`,
      version: "1.1.0",
      id: label.toLowerCase(),
      kind: "agent-provider",
      label,
      bundled: true,
    })),
  ],
  outdatedRunners: ["attic"],
  bundled: [
    { id: "linear", kind: "issue-provider", label: "Linear" },
    { id: "jira", kind: "issue-provider", label: "Jira" },
    { id: "opencode", kind: "agent-provider", label: "OpenCode", version: "1.0.0" },
    { id: "exe-dev", kind: "vm-provider", label: "exe.dev" },
  ],
  available: [
    {
      package: "@acme/paws-lantern",
      version: "1.1.0",
      id: "lantern",
      kind: "agent-provider",
      label: "Lantern",
      bundled: false,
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
      bundledCopy: "1.0.0",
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
      bundledCopy: "1.0.0",
    },
  ],
};
const api = { ...statusApi(), [PACKAGES]: packages };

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

export default [
  {
    name: "workspace-plugin-packages",
    path,
    widths: [1440, 1024, 390],
    api,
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
    path,
    widths: [1440, 390],
    ready: "#plugin-settings [aria-label=Count]",
    api: {
      ...api,
      "/api/auth/session": {
        role: "admin",
        pluginSystem: true,
        workspaceId: "workspace",
        userId: "admin",
        csrfToken: "",
        user: { name: "Aisha Khan", email: "aisha@example.com" },
        workspaces: [{ id: "workspace", name: "Acme" }],
        setup: { repositories: 1, complete: true },
      },
      "/api/settings/plugins": {
        admin: true,
        revision: 1,
        repositories: ["acme/web"],
        entries: [
          {
            id: "vm-provider:sample",
            version: "1.0.0",
            schemaVersion: 1,
            schema: {
              type: "object",
              properties: {
                allow: { type: "boolean", title: "Make new VMs here" },
                count: { type: "integer", minimum: 1 },
                region: { type: "string", enum: ["Europe", "USA"] },
              },
            },
            workspace: { count: 3 },
            defaults: { allow: true, count: 2, region: "Europe" },
            effective: { allow: true, count: 3, region: "Europe" },
            sources: { count: "workspace", allow: "default", region: "default" },
            bindings: [{ id: "access", version: 1 }],
            canCheck: true,
          },
        ],
      },
      "/api/settings/vm-providers": { plugins: [], tailscale: { set: false }, nextCheckAt: null },
    },
  },
] satisfies Screen[];
