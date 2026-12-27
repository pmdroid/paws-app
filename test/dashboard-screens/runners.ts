import type { Page } from "@playwright/test";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const GB = 1024 ** 3;
const minutes = (count: number) => now - count * 60_000;

const BUILD = "01K7BUILD00000000000000001";
const HOSTS = ["01K7VMHOST0000000000000001", "01K7VMHOST0000000000000002"] as const;
const OTHER = "01K7STUDIO0000000000000001";

const agent = (name: string, current: string) => ({
  agent: name,
  current,
  pending: null,
  reportedAt: minutes(4),
});
const signedIn = (...names: string[]) => names.map((name) => ({ agent: name, state: "signed-in" }));
const session = (
  runId: string,
  identifier: string,
  title: string,
  phase: string,
  startedAt: number,
  movable = true,
) => ({ runId, identifier, title, phase, startedAt, movable });
const metrics = (
  seconds: number,
  [cpuPercent, cpuCount]: [number, number],
  [memoryTotal, memoryFree]: [number, number],
  [diskTotal, diskFree]: [number, number],
  load1: number,
) => ({
  cpuPercent,
  cpuCount,
  memoryTotalBytes: memoryTotal * GB,
  memoryAvailableBytes: memoryFree * GB,
  load1,
  load5: load1 * 0.9,
  load15: load1 * 0.8,
  diskTotalBytes: diskTotal * GB,
  diskFreeBytes: diskFree * GB,
  strayProcesses: [],
  reportedAt: now - seconds * 1000,
});

const os = { id: "ubuntu", version: "24.04" };
const version = "0.1.114";
const claude = agent("claude", "2.1.7");
const codex = agent("codex", "0.61.0");
const codexPackage = {
  ...codex,
  pending: {
    version: "0.62.0",
    status: "failed",
    error: "The runner didn't finish the install within 15 minutes.",
    plugin: true,
  },
};

const runners = [
  {
    id: BUILD,
    name: "eng-101-vm",
    isolation: "issue_vm",
    ownerUserId: "admin",
    ownerName: "Aisha Khan",
    status: "active",
    hasRunWork: true,
    os,
    version,
    agentUser: "paws-agent",
    idle: false,
    slots: { used: 1, total: 1 },
    metrics: metrics(12, [31, 8], [32, 19], [480, 312], 2.41),
    running: [
      session(
        "run-101",
        "ENG-101",
        "Rate limit the public search endpoint",
        "working",
        minutes(28),
      ),
    ],
    agents: signedIn("claude", "codex"),
    codingAgents: [claude, codex],
    skills: [
      {
        name: "release-notes",
        version: "1.4.0",
        installedVersion: "1.4.0",
        state: "up_to_date",
        error: null,
        reportedAt: minutes(4),
      },
      {
        name: "api-review",
        version: "2.0.1",
        installedVersion: "2.0.0",
        state: "out_of_date",
        error: null,
        reportedAt: minutes(4),
      },
    ],
    runtimes: [
      {
        tool: "node",
        version: "24.4.0",
        status: "installed",
        error: null,
        reportedAt: minutes(60),
      },
      { tool: "bun", version: "1.4.4", status: "installed", error: null, reportedAt: minutes(60) },
    ],
    repositories: { admin: null, host: null },
  },
  {
    id: HOSTS[0],
    name: "vm-host-01",
    ownerUserId: "admin",
    ownerName: "Aisha Khan",
    status: "active",
    hasRunWork: true,
    os,
    version,
    idle: false,
    slots: { used: 0, total: 4 },
    repositories: { admin: ["acme/platform", "acme/web"], host: null },
    metrics: metrics(8, [18, 16], [64, 41], [960, 702], 1.86),
    running: [],
    codingAgents: [claude, codexPackage],
  },
  {
    id: HOSTS[1],
    name: "vm-host-02",
    ownerUserId: "admin",
    ownerName: "Aisha Khan",
    status: "draining",
    hasRunWork: true,
    os,
    version: "0.1.112",
    idle: true,
    slots: { used: 0, total: 2 },
    metrics: metrics(21, [4, 8], [32, 27], [480, 401], 0.22),
    running: [],
    codingAgents: [claude],
  },
  {
    id: OTHER,
    name: "studio-03",
    ownerUserId: "jonas",
    ownerName: "Jonas Berg",
    status: "paused",
    hasRunWork: true,
    os: { id: "debian", version: "13" },
    version,
    idle: true,
    slots: { used: 0, total: 2 },
    metrics: metrics(33, [2, 4], [16, 12], [240, 96], 0.08),
    running: [],
    agents: [{ agent: "claude", state: "signed-in" }],
    codingAgents: [claude],
  },
];

const host = (id: string, name: string, status: string, used: number, total: number) => ({
  id,
  name,
  status,
  online: true,
  slots: { used, total },
  vm: { vcpus: 4, memoryGb: 8, diskGb: 40 },
  addedBy: "Aisha Khan",
});

const listing = {
  runners,
  serverVersion: version,
  latestRunnerVersion: version,
  minimumRunnerVersion: "0.1.100",
  workspaceReady: true,
  agentVersions: [
    { agent: "claude", offered: "2.1.7", refused: [], checkedAt: minutes(35) },
    { agent: "codex", offered: "0.61.0", refused: [], checkedAt: minutes(35) },
  ],
};

const usage = (
  id: string,
  identifier: string,
  title: string,
  purpose: string,
  outcome: string,
  startedAt: number,
  length: number,
) => ({
  commandId: `command-${id}`,
  runnerId: BUILD,
  runnerName: "eng-101-vm",
  runId: `run-${id}`,
  identifier,
  title,
  agent: "claude",
  resolvedModel: null,
  purpose,
  outcome,
  startedAt,
  endedAt: startedAt + length * 60_000,
  accountLabel: "Work",
  accountNamed: true,
});

const api = {
  ...statusApi(),
  "/api/runners": listing,
  "/api/vm-hosts": {
    hosts: [
      host(HOSTS[0], "vm-host-01", "active", 1, 4),
      host(HOSTS[1], "vm-host-02", "draining", 0, 2),
    ],
    grant: null,
  },
  "/api/settings/issue-vm/members": { defaultLimit: 2, members: [] },
  "/api/runners/issue-vms": {
    vms: [
      {
        state: "awake",
        phase: "ready",
        stateSince: minutes(28),
        identifier: "ENG-101",
        title: "Rate limit the public search endpoint",
        memberName: "Aisha Khan",
        provider: "exe-dev",
        providerLabel: "exe.dev",
        hostRunnerName: null,
        runnerId: BUILD,
        spec: { vcpus: 8, memoryGb: 32 },
        detail: null,
        failure: null,
      },
      {
        state: "awake",
        phase: "ready",
        stateSince: minutes(14),
        identifier: "ENG-112",
        title: "Show the build number in the footer",
        memberName: "Mara Lind",
        provider: "host",
        hostRunnerName: "vm-host-01",
        runnerId: null,
        spec: { vcpus: 4, memoryGb: 8 },
        detail: null,
        failure: null,
      },
    ],
  },
  "/api/settings/runner-prices": {
    runners: [
      { runnerId: HOSTS[0], monthlyUsd: 164 },
      { runnerId: HOSTS[1], monthlyUsd: 89 },
      { runnerId: OTHER, monthlyUsd: null },
    ],
  },
  "/api/settings/agent-updates": {
    newRunners: true,
    daily: true,
    hourUtc: 4,
    agents: { claude: true, codex: true },
    agentNames: ["claude", "codex"],
    lastDaily: "2026-10-09",
  },
  "/api/runners/usage": {
    usage: [
      usage(
        "101",
        "ENG-101",
        "Rate limit the public search endpoint",
        "implement",
        "completed",
        minutes(64),
        22,
      ),
      usage(
        "97",
        "ENG-97",
        "Move the invoice totals into the header",
        "implement",
        "completed",
        minutes(190),
        41,
      ),
    ],
  },
  "/api/workspaces/members": {
    members: [
      { id: "admin", name: "Aisha Khan", active: 1, revokedAt: null },
      { id: "jonas", name: "Jonas Berg", active: 1, revokedAt: null },
      { id: "mara", name: "Mara Lind", active: 1, revokedAt: null },
    ],
  },
};

const noRunners = {
  ...api,
  "/api/runners": { ...listing, runners: [], agentVersions: [] },
  "/api/vm-hosts": { hosts: [], grant: null },
  "/api/runners/issue-vms": { vms: [] },
  "/api/settings/runner-prices": { runners: [] },
  "/api/settings/agent-updates": {},
  "/api/settings/vm-providers": {
    plugins: [{ id: "exe-dev", canPlace: true, status: { set: true } }],
  },
};

async function openRow(page: Page) {
  await page.locator(`[data-runner-row="${HOSTS[0]}"] a`).first().click();
}

async function addRunner(page: Page) {
  await page.route("**/api/runners/enrollments", (route) =>
    route.fulfill({
      json: {
        token: "example-token",
        expiresAt: now + 10 * 60_000,
        name: "build-02",
        config: {
          controlPlaneUrl: "https://paws.example.com",
          runnerApiUrl: "https://paws.example.com:8788",
        },
      },
    }),
  );
  await page.locator("[data-runner-add]").first().click();
  await page.getByText(/KVM: not known/).waitFor();
  await page.locator('input[name="host-name"]').fill("build-02");
  await page.locator('[data-focus="enroll"]').click();
  await page.locator("#runner-enroll-command").waitFor();
}

async function failList(page: Page) {
  await page.route("**/api/runners", (route) =>
    route.fulfill({ status: 503, json: { error: "Paws is starting. Try again in a moment." } }),
  );
  await page.reload();
  await page.getByRole("alert").first().waitFor();
}

export default [
  { name: "runners", path: "/runners", api, ready: "[data-runner-row]" },
  { name: "runners-open", path: "/runners", api, ready: "[data-runner-row]", act: openRow },
  { name: "runners-detail", path: `/runners/${BUILD}`, api },
  { name: "runners-host", path: `/runners/${HOSTS[0]}`, api },
  { name: "runners-personal", path: `/runners/${OTHER}`, api },
  {
    name: "runners-draining",
    path: `/runners/${HOSTS[0]}`,
    api: {
      ...api,
      "/api/runners": {
        ...listing,
        runners: runners.map((r) =>
          r.id === HOSTS[0] ? { ...r, status: "draining", idle: true } : r,
        ),
      },
      "/api/vm-hosts": { hosts: [host(HOSTS[0], "vm-host-01", "draining", 1, 4)], grant: null },
    },
    widths: [1440, 390],
  },
  { name: "runners-add-machine", path: "/runners", api, act: addRunner },
  { name: "runners-error", path: "/runners", api, act: failList },
  { name: "runners-empty", path: "/runners", api: noRunners, ready: "#runners-empty-heading" },
  {
    name: "runners-setup",
    path: "/runners",
    api: { ...noRunners, "/api/runners": { runners: [], setupRequired: true } },
  },
] satisfies Screen[];
