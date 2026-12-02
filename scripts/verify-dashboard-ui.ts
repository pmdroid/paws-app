import { chromium, expect, type Page, type Route } from "@playwright/test";
import { eq } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startDashboardFixture } from "../test/dashboard-fixture";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutbox,
  enterMergeQueue,
  insertQueuedItem,
  recordItemFiledIssueSteps,
  recordItemPullRequest,
  replaceWorkspaceRepositories,
} from "../src/db";

const args = process.argv.slice(2);
const screenshotsOnly = args.includes("--screenshots");
const out =
  args.find((arg) => arg !== "--screenshots") ??
  join(process.env.TMPDIR ?? "/tmp", `paws-dashboard-ui-${Date.now()}`);
mkdirSync(out, { recursive: true });
const repositoriesOnly = process.argv.includes("--repository-vm");
const f = await startDashboardFixture({
  readRepositoryVm: async (repository) =>
    repository === "acme/app"
      ? { resources: { cpus: 16, memory_gb: 32, disk_gb: 80 }, packages: ["binutils", "libc6-dev"] }
      : { packages: [] },
});

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
});
type Request = { page: string; path: string; status: number; bytes: number };
const requests: Request[] = [];
const visits: Array<{
  page: string;
  width: number;
  requests: number;
  bytes: number;
  statements: number;
}> = [];
const links: Array<{ from: string; expected: string; reached: string }> = [];
const errors: string[] = [];
let current = "";
const PAGE_RESOURCE =
  /^\/api\/(overview|issues|questions|merge-queue|evidence(\/[^/]+\/metadata)?$|status)/;

const AGENT_ACCOUNTS = [
  ["A1", "claude", "Work", true, { refreshedAt: Date.now() - 600_000, runner: null }],
  ["A2", "claude", "Personal", false, null],
  ["A3", "codex", "Team", false, { refreshedAt: Date.now() - 60_000, runner: null }],
].map(([id, agent, label, extraUsage, credential], index) => ({
  ...{ id, agent, label, extraUsage, credential, signingIn: false },
  usage:
    index === 0
      ? {
          observedAt: Date.now() - 120_000,
          limits: [{ window: "5h", usedPercent: 62, resetsAt: Date.now() + 7_200_000 }],
        }
      : null,
  ...(index === 2 ? { auth: "api_key" } : {}),
}));

const mergingFixture = {
  default: { order: "queue", mainMoved: "overlap" },
  lanes: ["project"],
  noProject: "own",
  parallel: 1,
  riskGate: { on: true },
  autoApproveHighRisk: false,
  ignoredComments: [
    {
      repository: "acme/platform",
      ignoreCommentBots: ["codecov[bot]"],
      ignoreCommentMarkers: ["<!-- deploy-security-proof -->"],
    },
  ],
  sessionDone: "pull_request",
  sessionQuietMinutes: 10,
  repositories: {
    "acme/platform": {
      packages: ["apps/*"],
      reviewApps: ["review-bot"],
      suggestedFindings: false,
    },
  },
  projects: { "project-one": { lane: "repository" } },
};

async function open(width: number, cookie = f.cookie) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.setExtraHTTPHeaders({ cookie });
  const page = await context.newPage();
  await page.route("**/api/workspaces/github-app", (route) =>
    route.fulfill({
      json: { configured: true, canManage: true, webhookUrl: "", permissions: {}, events: [] },
    }),
  );
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith("/api/")) return;
    const body = await response.body().catch(() => Buffer.alloc(0));
    requests.push({
      page: current,
      path: `${url.pathname}${url.search}`,
      status: response.status(),
      bytes: body.byteLength,
    });
  });
  return page;
}

async function visit(page: Page, width: number, name: string, path: string, heading: string) {
  current = `${name}@${width}`;
  const before = { requests: requests.length, statements: f.statements() };
  await page.goto(`${f.origin}${f.fill(path)}`);
  await expect(page.locator("#content h1").first()).toHaveText(heading);
  await page.waitForTimeout(5_600);
  const seen = requests.slice(before.requests);
  visits.push({
    page: name,
    width,
    requests: seen.length,
    bytes: seen.reduce((sum, request) => sum + request.bytes, 0),
    statements: f.statements() - before.statements,
  });
  await page.screenshot({ path: join(out, `${name}-${width}.png`), fullPage: true });
  return seen;
}

async function follow(page: Page, from: string, expected: string, text?: string) {
  await page.goto(`${f.origin}${f.fill(from)}`);
  await expect.poll(() => page.url().slice(f.origin.length)).toBe(f.fill(expected));
  if (text) await expect(page.locator("#content")).toContainText(text);
  links.push({
    from: f.fill(from),
    expected: f.fill(expected),
    reached: page.url().slice(f.origin.length),
  });
}

async function verifyRepositoryVm() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: ["acme/app", "acme/docs"].map((repository) => ({ repository, teamId: "team" })),
    now: Date.now(),
  });
  const path = "/dashboard/workspace/repositories";
  for (const width of [1440, 390]) {
    const admin = await open(width, f.adminCookie);
    await admin.goto(`${f.origin}${path}`);
    const row = admin
      .getByRole("listitem")
      .filter({ has: admin.getByRole("heading", { name: "acme/app", exact: true }) });
    await expect(row.getByText("Requested 16 vCPU / 32 GB / 80 GB disk")).toBeVisible();
    await expect(row.getByText("Packages: binutils, libc6-dev")).toBeVisible();
    await expect(row.getByText("Installed in issue VMs only")).toBeVisible();
    await expect(admin.getByText("No vm.yaml: default 4 vCPU / 8 GB")).toBeVisible();
    await row.getByLabel("VM cap").selectOption("8/16");
    await row.getByLabel("VM pin").selectOption("4/8");
    await row.getByRole("button", { name: "Save VM settings" }).click();
    await expect(row.getByText("VM settings saved.")).toBeVisible();
    await admin.reload();
    await expect(row.getByLabel("VM cap")).toHaveValue("8/16");
    await expect(row.getByLabel("VM pin")).toHaveValue("4/8");
    await expect(row.getByText("The VM request exceeds the cap.")).toBeVisible();
    expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await admin.screenshot({ path: join(out, `repository-vm-${width}.png`), fullPage: true });
    await row.getByLabel("VM cap").selectOption("/");
    await row.getByLabel("VM pin").selectOption("/");
    await row.getByRole("button", { name: "Save VM settings" }).click();
    await expect(row.getByText("VM settings saved.")).toBeVisible();
    await expect(row.getByText("The VM request exceeds the cap.")).toHaveCount(0);
    await admin.context().close();
  }
  const member = await open(390);
  await member.goto(`${f.origin}${path}`);
  await expect(member).toHaveURL(`${f.origin}/dashboard/settings/account`);
  await expect(member.getByRole("button", { name: "Save VM settings" })).toHaveCount(0);
  expect(
    (
      await member.request.put(`${f.origin}/api/settings/repository-vm`, {
        headers: { origin: f.origin, "x-paws-csrf": f.csrfToken },
        data: { repository: "acme/app", maxCpus: 2, maxMemoryGb: 4 },
      })
    ).status(),
  ).toBe(403);
  expect(errors).toEqual([]);
  console.log(
    `PASS: repository VM save, reload, cap warning and member access. Evidence in ${out}`,
  );
}

const REFUSAL = "Your GitHub account can't read acme/widgets.";
async function prepareDashboard() {
  if (!screenshotsOnly)
    for (const [name, cookie, text, width] of (
      [
        ["setup-admin", f.adminCookie, "Choose repositories"],
        ["setup-member", f.cookie, "An admin is still setting up Paws."],
        ["sign-in", "", "After setup, other people only need to sign in with Linear."],
      ] as const
    ).flatMap((screen) => [1440, 390].map((size) => [...screen, size] as const))) {
      current = `${name}@${width}`;
      const page = await open(width, cookie);
      await page.route("**/api/workspaces/github-connect", (route) =>
        route.fulfill({
          json: { status: "needs_repositories", canManage: true, requiresSignIn: false },
        }),
