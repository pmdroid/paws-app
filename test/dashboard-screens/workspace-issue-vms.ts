import { TEST_VMS } from "../vm-providers";
import { issueVmCatalog } from "../../src/issue-vm/resources";
import { statusApi, type Screen } from "./screen";

const now = "2026-12-21T22:15:00.000Z";
const minutesAgo = (minutes: number) => Date.parse(now) - minutes * 60_000;
const HOST = "01JAGENTB0X000000000000001";
const LAPTOP = "01JLAPT0P00000000000000002";

const vm = { memberName: "Aisha Khan", hostRunnerName: null, runnerId: null, failure: null };
const small = { vcpus: 2, memoryGb: 4 };
const usual = { vcpus: 4, memoryGb: 8 };
const own = [
  {
    ...vm,
    provider: "host",
    state: "awake",
    phase: "ready",
    hostRunnerName: "agentbox",
    identifier: "ACME-3015",
    title: "Wire the OAuth client ID into the desktop sign-in and its settings page",
    spec: usual,
    stateSince: minutesAgo(40),
  },
  {
    ...vm,
    provider: "boat",
    providerLabel: "Boat",
    state: "asleep",
    phase: "asleep",
    identifier: "ACME-2476",
    title: "Add a search field to settings",
    spec: small,
    stateSince: minutesAgo(6 * 60),
  },
];
const theirs = {
  ...vm,
  memberName: "Jonas Weber",
  provider: "exe-dev",
  providerLabel: "exe.dev",
  state: "creating",
  phase: "booting",
  identifier: "ACME-3133",
  title: "Redesign the Runners page",
  spec: usual,
  stateSince: minutesAgo(8),
};

const limits = { perMember: 4, workspaceMax: 10, deleteAfterHours: 7 * 24 };
const member = (userId: string, name: string, role: string, awake: number, asleep: number) => ({
  userId,
  name,
  role,
  inUse: { creating: 0, awake, asleep, total: awake + asleep },
  limit: limits.perMember,
  grant: null,
});
const aisha = member("aisha", "Aisha Khan", "admin", 1, 1);
const members = (rows: unknown[]) => ({
  defaultLimit: limits.perMember,
  workspaceMax: limits.workspaceMax,
  deleteAfterHours: limits.deleteAfterHours,
  failingDeletes: [],
  members: rows,
});
const session = (role: string) => ({
  userId: "aisha",
  role,
  workspaceId: "workspace",
  csrfToken: "fixture",
  user: { name: "Aisha Khan", email: "aisha@example.com" },
  workspaces: [{ id: "workspace", name: "Acme", role }],
  setup: { repositories: 2, complete: true },
});
const host = (runnerId: string, vmHost: boolean) => ({
  runnerId,
  vmHost,
  cpuCount: 12,
  memoryTotalBytes: 32 * 1024 ** 3,
});
const plugin = (id: string, label: string, status: object, canPlace = true) => ({
  id,
  label,
  canPlace,
  status,
});

const prices = {
  prices: { "exe-dev": 0.21, boat: 0.036 },
  catalog: issueVmCatalog(TEST_VMS),
};
const admin = {
  ...statusApi(),
  "/api/settings/restart": { refusal: null, instance: "one", live: ["one"], working: 2 },
  "/api/settings/issue-vm/provider-order": ["exe-dev", "boat", "hetzner"],
  "/api/auth/session": session("admin"),
  "/api/settings/issue-vm/spend": {
    month: "2026-12",
    spentUsd: 128.4,
    monthlyLimitUsd: 500,
    memberMonthlyLimitUsd: 100,
    ...prices,
  },
  "/api/settings/issue-vm": limits,
  "/api/settings/issue-vm/members": members([
    aisha,
    member("jonas", "Jonas Weber", "member", 1, 0),
    member("mei", "Mei Tanaka", "member", 0, 0),
  ]),
  "/api/runners/issue-vms": { vms: [own[0], theirs, own[1]] },
  "/api/runners": {
    runners: [
      { id: HOST, name: "agentbox", ownerUserId: "aisha", status: "online" },
      { id: LAPTOP, name: "workbench", ownerUserId: "aisha", status: "online" },
    ],
  },
  [`/api/runners/${HOST}/vm-host`]: host(HOST, true),
  [`/api/runners/${LAPTOP}/vm-host`]: host(LAPTOP, false),
  "/api/settings/vm-providers": {
    plugins: [
      plugin("exe-dev", "exe.dev", { set: true }),
      plugin("boat", "Boat", {
        set: true,
        check: { state: "rejected", message: "boat refused the key.", facts: [] },
      }),
      {
        ...plugin("hetzner", "Hetzner Cloud", { set: false, off: true }, false),
        managed: true,
        note: "Enter a Hetzner Cloud token, location and server type, then restart Paws.",
      },
      { ...plugin("archive", "Archive Cloud", { set: true }, false), installed: false },
    ],
    network: {
      active: "direct",
      choices: ["auto", "direct", "tailscale"],
      next: { network: "tailscale", reason: "Tailscale is installed and has its key." },
      automatic: "tailscale",
      settings: {
        network: "auto",
        direct: { private: ["10.8.0.0/24", "*.wg.example"], preview_host: null },
      },
      check: { ok: true, detail: "Direct" },
      setup: null,
      reach: { vm: "paws-vm-1", ok: true, at: minutesAgo(3) },
      preview: null,
    },
  },
};
const path = "/workspace/virtual-machines";
const ready = "#issue-vm-settings .ds-setting";

export default [
  { name: "workspace-issue-vms", path, now, ready, api: admin },
  {
    name: "workspace-issue-vms-in-use",
    path,
    now,
    ready,
    api: admin,
    act: (page) => page.locator("#issue-vm-members").scrollIntoViewIfNeeded(),
  },
  {
    name: "workspace-issue-vms-hosts",
    path,
    now,
    ready,
    api: admin,
    act: (page) => page.locator('[data-vm-tab="vm-hosts"]').click(),
  },
  {
    name: "workspace-issue-vms-providers",
    path,
    now,
    ready,
    api: admin,
    act: (page) => page.locator('[data-vm-tab="vm-providers"]').click(),
  },
  {
    name: "workspace-issue-vms-network",
    path,
    now,
    ready,
    api: admin,
    act: async (page) => {
      await page.locator('[data-vm-tab="vm-providers"]').click();
      await page.locator("#issue-vm-network-preview").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-issue-vms-editing",
    path,
    now,
    ready,
    api: admin,
    act: async (page) => {
      await page.locator("#issue-vm-grant-add > summary").click();
      await page.locator("#issue-vm-grant-limit").scrollIntoViewIfNeeded();
    },
  },
] satisfies Screen[];
