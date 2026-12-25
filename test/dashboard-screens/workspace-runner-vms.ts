import type { Page } from "@playwright/test";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const checked = (state: string, message: string, facts: Record<string, string>) => ({
  state,
  message,
  facts: Object.entries(facts).map(([name, text]) => ({
    name,
    text,
    level: state === "working" ? "ok" : "error",
  })),
  checkedAt: now - 180_000,
  lastWorkingAt: null,
});
const configuration = (id: string, label: string, value: string) => ({
  scope: "workspace",
  canEdit: true,
  restartRequired: false,
  fields: [{ id, label, type: "text", help: "Leave empty to start from the provider's image." }],
  values: { [id]: value },
});
const size = (vcpus: number, usd: number) => ({
  vcpus,
  memoryGb: vcpus * 2,
  diskGb: 25,
  hourlyUsd: usd,
});

const exeDev = {
  id: "exe-dev",
  label: "exe.dev",
  credential: { key: "exeDev", label: "exe.dev API token", help: "Connect an exe.dev account." },
  canCheck: true,
  canPlace: true,
  configuration: configuration("image", "Runner image", ""),
  status: {
    set: true,
    off: false,
    vms: [],
    check: checked("working", "exe.dev accepted the key.", {
      key: "exe.dev accepted the key",
      vms: "2 VMs, 0 not running",
    }),
  },
};
const boat = {
  id: "boat",
  label: "Boat",
  credential: { key: "boat", label: "Boat API key", help: "Connect a Boat workspace." },
  canCheck: true,
  canPlace: true,
  configuration: configuration("snapshot", "Issue VM snapshot", "runner-base-12"),
  status: {
    set: true,
    off: false,
    vms: [{ vmName: "paws-vm-1", runnerId: "01JRUNNER0000000000000000C", step: "ready" }],
    check: checked("working", "boat accepted the key.", {
      key: "boat accepted the key",
      plan: "Team",
      vms: "1 of 10 VMs",
    }),
  },
};
const hetzner = {
  id: "hetzner",
  label: "Hetzner Cloud",
  canPlace: false,
  note: "Enter a Hetzner Cloud token, location, server type and prices, then restart Paws.",
  configuration: {
    scope: "installation",
    canEdit: true,
    restartRequired: true,
    fields: [
      { id: "apiToken", label: "Hetzner Cloud API token", type: "password" },
      { id: "location", label: "Location", type: "text", required: true },
      { id: "serverType", label: "Server type", type: "text", required: true },
      {
        id: "serverHourlyUsd",
        label: "Server price per hour in USD",
        type: "text",
        required: true,
      },
      {
        id: "ipv4HourlyUsd",
        label: "Public IPv4 price per hour in USD",
        type: "text",
        required: true,
      },
      { id: "firewallId", label: "Existing firewall ID (optional)", type: "text" },
      { id: "placement", label: "Allow new Hetzner issue VMs", type: "boolean" },
    ],
    values: {
      apiToken: null,
      location: null,
      serverType: null,
      serverHourlyUsd: null,
      ipv4HourlyUsd: null,
      firewallId: "",
      placement: false,
    },
  },
  status: { set: false, off: true, check: null },
};
const tailscale = {
  set: true,
  check: checked("working", "A new VM joined the tailnet with the key.", {
    join: "paws-vm-1 joined at 2026-10-09 22:12 UTC",
  }),
};

const providers = (plugins: object[]) => ({ plugins, tailscale, nextCheckAt: now + 2_700_000 });
const api = {
  ...statusApi(),
  "/api/runners": {
    runners: [{ id: "01JRUNNER0000000000000000C", name: "boat-runner-1", status: "active" }],
  },
  "/api/settings/vm-providers": providers([exeDev, boat, hetzner]),
  "/api/settings/runner-prices": {
    runners: [
      { runnerId: "01JRUNNER0000000000000000A", name: "agentbox", monthlyUsd: 89 },
      { runnerId: "01JRUNNER0000000000000000B", name: "mac-mini", monthlyUsd: null },
    ],
  },
  "/api/settings/issue-vm/spend": {
    month: "2026-10",
    spentUsd: 12.4,
    monthlyLimitUsd: 50,
    prices: { "exe-dev": 0.21, boat: 0.036 },
    catalog: {
      checkedAt: "2026-10-01",
      sizes: { "exe-dev": [size(2, 0.105), size(4, 0.21)], boat: [size(2, 0.018), size(4, 0.036)] },
    },
  },
};
const path = "/workspace/runner-vms";
const ready = '[data-vm-provider="boat"]';

export default [
  { name: "workspace-runner-vms", path, api, ready },
  {
    name: "workspace-runner-vms-recovery",
    path,
    ready,
    api: {
      ...api,
      "/api/settings/vm-providers": providers([
        {
          id: "archive",
          label: "Archive Cloud",
          installed: false,
          credential: { key: "archive", label: "Archive key", help: "" },
          configuration: configuration("snapshot", "Snapshot", "nightly"),
          status: {
            set: true,
            check: null,
            vms: [
              { vmName: "machine", providerVmId: "server-2048", runnerId: null, step: "ready" },
            ],
          },
        },
        boat,
      ]),
    },
  },
  {
    name: "workspace-runner-vms-more",
    path,
    api,
    ready,
    act: async (page: Page) =>
      await page.locator("[data-runner-price]").last().scrollIntoViewIfNeeded(),
  },
  {
    name: "workspace-runner-vms-open",
    path,
    api,
    ready,
    act: async (page: Page) => {
      await page.locator("#runner-vm-details-boat").click();
      await page.locator("#runner-vm-configure-boat").click();
    },
  },
  {
    name: "workspace-runner-vms-problems",
    path,
    api: {
      ...api,
      "/api/settings/vm-providers": providers([
        {
          ...exeDev,
          status: {
            ...exeDev.status,
            vms: [
              { vmName: "paws-vm-2", runnerId: null, step: "install" },
              {
                vmName: "paws-vm-3",
                runnerId: null,
                step: "failed",
                failure: "exe.dev has no capacity in this region.",
              },
            ],
          },
        },
        {
          ...boat,
          status: {
            ...boat.status,
            check: checked("rejected", "boat answered 401: the key was revoked.", {
              key: "boat answered 401",
            }),
          },
        },
      ]),
    },
    ready,
    act: async (page: Page) => {
      await page.locator('[data-provider-on="boat"]').press("Space");
      await page.locator("#runner-vm-details-boat").click();
      await page.locator("#runner-vm-replace-boat").click();
    },
  },
] satisfies Screen[];
