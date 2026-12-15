import { chromium, expect, type Page, type Route } from "@playwright/test";
import { eq } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IssueListItem, StatusItem, StatusMergeEntry } from "../src/dashboard/src/contract";
import {
  fullStatusFixture,
  issueCiFixture,
  issueList,
  mergeQueueOf,
  overviewOf,
} from "../src/dashboard/test/fixtures";
import { startDashboardFixture } from "../test/dashboard-fixture";
import { seed } from "../test/pglite-fixtures";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutbox,
  enterMergeQueue,
  insertQueuedItem,
  recordItemFiledIssueSteps,
  recordItemPullRequest,
  replaceWorkspaceRepositories,
  updateSetting,
} from "../src/db";

const args = process.argv.slice(2);
const repositoriesOnly = args.includes("--repositories");
const screenshotsOnly = args.includes("--screenshots");
const issueCiOnly = args.includes("--issue-ci");
const agentUpdatesOnly = args.includes("--agent-updates");
const out =
  args.find((arg) => !arg.startsWith("--")) ??
  join(process.env.TMPDIR ?? "/tmp", `paws-dashboard-ui-${Date.now()}`);
mkdirSync(out, { recursive: true });
const f = await startDashboardFixture({
  agentSettings: repositoriesOnly || args.includes("--failover-context"),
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
          limits: [{ window: "5h", usedPercent: 100, resetsAt: Date.now() + 7_200_000 }],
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

async function open(width: number, cookie = f.cookie, timezoneId?: string) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId });
  await context.setExtraHTTPHeaders({ cookie });
  await context.route("**/api/workspaces/github-connect", (route) =>
    route.fulfill({
      json: {
        status: "connected",
        canManage: cookie === f.adminCookie,
        requiresSignIn: false,
        repositoryCount: 1,
      },
    }),
  );
  await context.route("**/api/workspaces/github-setup*", (route) =>
    route.fulfill({ json: { signedIn: false, mappings: [] } }),
  );
  const page = await context.newPage();
  await page.route("**/api/workspaces/github-app", (route) =>
    route.fulfill({
      json: { configured: true, canManage: true, webhookUrl: "", permissions: {}, events: [] },
    }),
  );
  await page.route(/\/api\/workspaces\/github-connect$/, (route) =>
    route.fulfill({
      json: { status: "setup_required", canManage: cookie === f.adminCookie },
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

async function verifyAlerts() {
  for (const width of [1440, 390]) {
    const admin = await open(width, f.adminCookie);
    await admin.route("**/api/settings/alerts/slack-channels", (route) =>
      route.fulfill({ json: { channels: [{ id: "C1", name: "ops", isMember: false }] } }),
    );
    await admin.route("**/api/workspaces/github-connect", (route) =>
      route.fulfill({ json: { status: "connected", canManage: true, repositoryCount: 1 } }),
    );
    await admin.goto(`${f.origin}/dashboard/workspace/alerts`);
    await expect(admin.locator('#alerts-channel option[value="C1"]')).toHaveText(
      "#ops · Paws isn't in this channel",
    );
    expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await admin.screenshot({ path: join(out, `settings-alerts-${width}.png`) });
    await admin.context().close();
  }
}

const PAWS_YAML_LINE =
  "VM size, Rulecheck mode and description are set in each repository's .agents/paws.yaml.";
const REMOVED_REPOSITORY_SETTINGS = /\/api\/settings\/repository-(vm|rules|descriptions)(\?|$)/;

async function verifyRepositories() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  const path = "/dashboard/workspace/repositories";
  for (const width of [1440, 390]) {
    const removed: string[] = [];
    const admin = await open(width, f.adminCookie);
    admin.on("request", (request) => {
      const url = new URL(request.url());
      if (REMOVED_REPOSITORY_SETTINGS.test(url.pathname)) removed.push(url.pathname);
    });
    await admin.goto(`${f.origin}${path}`);
    const root = admin.locator("#repositories-settings");
    await expect(root.getByRole("heading", { name: "GitHub access" })).toBeVisible();
    await expect(root.getByText(PAWS_YAML_LINE)).toBeVisible();
    await expect(root.locator("code")).toHaveText(".agents/paws.yaml");
    await expect(root.locator('[role="alert"]')).toHaveCount(0);
    await expect(root.getByLabel("Agents may read the repository")).toBeChecked();
    await root.getByLabel("Use local mirrors").check();
    await root.getByRole("button", { name: "Save GitHub access" }).click();
    await expect(root.getByText("Settings saved.")).toBeVisible();
    await admin.reload();
    await expect(root.getByLabel("Use local mirrors")).toBeChecked();
    await root.getByLabel("Use local mirrors").uncheck();
    await root.getByRole("button", { name: "Save GitHub access" }).click();
    await expect(root.getByText("Settings saved.")).toBeVisible();
    for (const label of ["VM cap", "VM pin"]) await expect(admin.getByLabel(label)).toHaveCount(0);
    for (const name of ["Save VM settings", "Rules", "Save rule settings", "Add description"])
      await expect(admin.getByRole("button", { name, exact: true })).toHaveCount(0);
    await expect(admin.locator(".repository-description")).toHaveCount(0);
    expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await admin.screenshot({ path: join(out, `repositories-${width}.png`), fullPage: true });
    const member = await open(width);
    member.on("request", (request) => {
      const url = new URL(request.url());
      if (REMOVED_REPOSITORY_SETTINGS.test(url.pathname)) removed.push(url.pathname);
    });
    await member.goto(`${f.origin}${path}`);
    await expect(member).toHaveURL(`${f.origin}${path}`);
    if (width > 390)
      await expect(member.getByRole("link", { name: "Repositories", exact: true })).toBeVisible();
    await expect(member.locator("#repositories-settings").getByText(PAWS_YAML_LINE)).toBeVisible();
    await expect(member.locator("#repositories-settings form")).toHaveCount(0);
    expect(await member.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await member.screenshot({ path: join(out, `repositories-member-${width}.png`) });
    await member.context().close();
    await admin.context().close();
    expect(removed).toEqual([]);
  }
  expect(errors).toEqual([]);
  console.log(
    `PASS: Settings › Repositories shows GitHub access and the .agents/paws.yaml line, with no VM, Rulecheck or description editors. Evidence in ${out}`,
  );
}

const REFUSAL = "Your GitHub account can't read acme/widgets.";
async function prepareDashboard() {
  if (!screenshotsOnly && !issueCiOnly)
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
      );
      await page.route("**/api/workspaces/github-setup*", (route) =>
        route.request().method() === "PUT"
          ? route.fulfill({ status: 409, json: { error: REFUSAL } })
          : route.fulfill({
              json: {
                signedIn: true,
                login: "octo",
                installations: [{ id: "1", account: "acme" }],
                installationId: "1",
                repositories: [{ repository: "acme/app", private: true }],
                teams: [{ id: "team", name: "Team", key: "TEAM" }],
                mappings: [],
              },
            }),
      );
      for (const path of ["/dashboard", "/dashboard/workspace/merging", "/dashboard/runners"]) {
        await page.goto(f.origin + path);
        await expect(page.locator("#content")).toContainText(text);
        await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
        await expect(page.locator("[data-setup-github] #workspace-github-integration")).toHaveCount(
          name === "setup-admin" ? 1 : 0,
        );
      }
      if (name === "setup-admin") {
        await page.getByLabel("Match acme/app to Team").check();
        await page.getByRole("button", { name: "Save repository access" }).click();
        await expect(page.locator("[data-setup-github] [data-feedback]")).toHaveText(REFUSAL);
      }
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(out, `${name}-${width}.png`), fullPage: true });
      await page.context().close();
    }
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  for (const [index, [identifier, title, linearIssueId]] of [
    ["PAS-3", "Fixture PAS-3", "lin-item-PAS-3"],
    ["PAS-4", "Fixture PAS-4", "lin-item-PAS-4"],
    ["PAS-9", "Document the follow-up flag in the settings guide", "lin-9"],
  ].entries())
    await f.db.run((q) =>
      recordItemFiledIssueSteps(q, {
        itemId: "PAS-1",
        linearIssueId,
        identifier,
        title,
        url: `https://linear.app/acme/issue/${identifier}`,
        started: index < 2,
        runId: f.runs["PAS-1"]!,
        filedAt: Date.now() + index,
      }),
    );
  const pull = async (itemId: string, pullNumber: number) => {
    const pullUrl = `https://github.com/acme/app/pull/${pullNumber}`;
    await recordItemPullRequest(f.db, { itemId, pullNumber, pullUrl, openedAt: Date.now() });
    await enqueueOutbox(f.db, {
      target: "linear",
      op: "activity",
      orderingKey: "session-mine",
      idempotencyKey: `${itemId}:pr:${pullNumber}`,
      payload: { sessionId: "session-mine", kind: "response", body: `Opened ${pullUrl}.` },
      now: Date.now(),
    });
  };
  await pull("PAS-1", 12);
  await pull("PAS-3", 13);
  for (const id of ["PAS-5", "PAS-6"])
    await insertQueuedItem(f.db, {
      id,
      sessionKey: "session-mine",
      title: `Fixture ${id}`,
      now: Date.now(),
    });
  const mergedHead = (await beginImplementRun(f.db, "PAS-6", Date.now())).run.id
    .padEnd(40, "0")
    .slice(0, 40);
  await enterMergeQueue(f.db, "PAS-6", {
    phase: "merge_queue",
    baseSha: mergedHead,
    wipCommit: mergedHead,
  });
  await applyWorkItemEvent(f.db, "PAS-6", "merge_accepted");
  await pull("PAS-6", 14);
  await insertQueuedItem(f.db, {
    id: "PAS-7",
    sessionKey: "session-mine",
    title: "Fixture PAS-7",
    now: Date.now(),
  });
  await beginImplementRun(f.db, "PAS-7", Date.now());
  const rounds = [
    ["turn_ended", {}],
    ["restart", { kind: "restart", reason: "findings" }],
    ["dispatched", {}],
    ["turn_ended", {}],
    ["blocking_question", { kind: "ask", reason: "rule_approval" }],
    ["reverify_requested", {}],
    ["closeout_accepted", {}],
  ] as const;
  for (const [event, record] of rounds) await applyWorkItemEvent(f.db, "PAS-7", event, record);
  await pull("PAS-7", 15);
}

async function verifyAgentUpdates() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  const path = "/dashboard/runners";
  const settings = "/api/settings/agent-updates";
  const runner = {
    id: "agent-updates-runner",
    name: "build-box",
    ownerUserId: "admin",
    status: "active",
    metrics: null,
    os: null,
    version: "1.2.0",
    idle: false,
    codingAgents: [
      {
        agent: "codex",
        current: "1.0.0",
        pending: { version: "1.1.0", status: "waiting", sessions: 2 },
      },
    ],
  };
  for (const width of [1440, 390]) {
    const initial = { newRunners: false, daily: true, hourUtc: 10, agents: { codex: false } };
    await updateSetting(f.db, "settings.agent-updates", () => JSON.stringify(initial));
    await updateSetting(f.db, "agent-updates.last-daily", () => "2026-12-01");
    const admin = await open(width, f.adminCookie, "Europe/Berlin");
    await admin.route("**/api/runners", (route) =>
      route.fulfill({ json: { runners: [runner], workspaceReady: true } }),
    );
    await admin.goto(`${f.origin}${path}`);
    const block = admin.getByRole("region", { name: "Agent updates" });
    const daily = block.getByRole("switch", { name: "Update all runners daily" });
    const newRunners = block.getByRole("switch", {
      name: "Update new runners to the newest agents",
    });
    const codex = block.getByRole("switch", { name: "Codex" });
    const hour = block.getByLabel("Daily update hour");
    const save = block.getByRole("button", { name: "Save", exact: true });
    await expect(daily).toBeChecked();
    await expect(newRunners).not.toBeChecked();
    await expect(codex).not.toBeChecked();
    await expect(hour).toHaveValue("10");
    await expect(block.getByText("10:00 UTC", { exact: true }).first()).toBeAttached();
    await expect(block.getByText(/(?:11|12):00 .* local time/)).toBeVisible();
    await expect(block.getByText(/Last daily run 2026-12-01 · next/)).toBeVisible();
    await expect(save).toBeDisabled();
    expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await block.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await admin.screenshot({ path: join(out, `agent-updates-${width}.png`) });

    await daily.uncheck();
    await expect(save).toBeEnabled();
    await daily.check();
    await expect(save).toBeDisabled();
    await daily.uncheck();
    await hour.selectOption("17");
    await codex.check();
    const [put] = await Promise.all([
      admin.waitForResponse(
        (response) => response.url().endsWith(settings) && response.request().method() === "PUT",
      ),
      save.click(),
    ]);
    expect(put.ok()).toBe(true);
    expect(put.request().postDataJSON()).toEqual({
      ...initial,
      daily: false,
      hourUtc: 17,
      agents: { claude: true, codex: true, grok: true, opencode: true },
    });
    await admin.reload();
    await expect(hour).toHaveValue("17");
    await expect(daily).not.toBeChecked();
    await expect(codex).toBeChecked();
    await expect(save).toBeDisabled();

    await admin.route("**/api/runners/usage?runner=*", (route) =>
      route.fulfill({ json: { usage: [] } }),
    );
    await admin.goto(`${f.origin}${path}/${runner.id}`);
    await expect(admin.getByText("Update to 1.1.0 waiting for 2 sessions to end")).toBeVisible();

    const member = await open(width);
    await member.route("**/api/runners", (route) =>
      route.fulfill({ json: { runners: [], workspaceReady: true } }),
    );
    const memberReads: string[] = [];
    member.on("request", (request) => {
      if (request.url().endsWith(settings)) memberReads.push(request.method());
    });
    await member.goto(`${f.origin}${path}`);
    await expect(member.getByRole("heading", { name: "Your runners" })).toBeVisible();
    await expect(member.getByRole("region", { name: "Agent updates" })).toHaveCount(0);
    expect(memberReads).toEqual([]);
    await member.context().close();
    await admin.context().close();
  }
  expect(errors).toEqual([]);
  console.log(`Agent update settings verified at 1440px and 390px. Screenshots: ${out}`);
}

async function verifyRunnerPackages() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  const personal = {
    id: "personal-runner",
    name: "Build runner",
    ownerUserId: "admin",
    status: "active",
    slots: { used: 0, total: 4 },
    version: "1.1.0",
    os: { id: "ubuntu", version: "24.04" },
    idle: true,
  };
  const host = { ...personal, id: "vm-host", name: "Workspace VM host" };
  const packageApi = (url: URL) => url.pathname === "/api/settings/runner-packages";
  const detail = (id: string) => `${f.origin}/dashboard/runners/${id}`;

  async function mockRunners(page: Page) {
    await page.route("**/api/runners", (route) =>
      route.fulfill({ json: { runners: [personal, host], workspaceReady: true } }),
    );
    await page.route("**/api/runners/usage?runner=*", (route) =>
      route.fulfill({ json: { usage: [] } }),
    );
    await page.route("**/api/vm-hosts", (route) => route.fulfill({ json: { hosts: [host] } }));
  }

  for (const width of [1440, 390]) {
    const page = await open(width, f.adminCookie);
    await mockRunners(page);
    const packageRequests: Array<{ method: string; runnerId: string | null }> = [];
    await page.route(packageApi, (route) => {
      const request = route.request();
      const runnerId = new URL(request.url()).searchParams.get("runner");
      const method = request.method();
      packageRequests.push({ method, runnerId });
      if (method !== "GET") return route.fulfill({ status: 405 });
      return route.fulfill({
        json: {
          runnerId,
          packages: ["unzip"],
          states: [
            { name: "git", state: "installed", version: "2.43", error: null },
            {
              name: "libpq-dev",
              state: "failed",
              version: null,
              error: "Package source unavailable",
            },
          ],
          requested: [
            { name: "git", repositories: ["acme/app"] },
            { name: "libpq-dev", repositories: ["acme/tools"] },
            { name: "jq", repositories: ["acme/app", "acme/tools"] },
          ],
          errors: [{ repository: "acme/worker", error: "Repository config unavailable" }],
        },
      });
    });
    await page.goto(detail(personal.id));
    const block = page.getByRole("region", { name: "Packages", exact: true });
    await expect(
      block.getByText(
        "Installed from vm.packages in .agents/paws.yaml of the repositories this runner worked on in the last 30 days.",
      ),
    ).toBeVisible();
    const rows = block.getByRole("listitem");
    await expect(rows).toHaveCount(3);
    for (const [name, statusAndRepositories] of [
      ["git", "Installed 2.43 · acme/app"],
      ["libpq-dev", "Failed: Package source unavailable · acme/tools"],
      ["jq", "Waiting · acme/app, acme/tools"],
    ]) {
      const row = rows.filter({ has: page.getByText(name, { exact: true }) });
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await expect(row.getByText(statusAndRepositories, { exact: true })).toBeVisible();
    }
    await expect(block.getByText("acme/worker · Repository config unavailable")).toBeVisible();
    await expect(block.locator("form, input")).toHaveCount(0);
    await expect(block.getByRole("button", { includeHidden: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await block.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(block).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: join(out, `runner-packages-${width}.png`) });

    await page.goto(detail(host.id));
    await expect(page.getByRole("heading", { name: "Execution history" })).toBeVisible();
    await expect(block).toHaveCount(0);
    expect(packageRequests.length).toBeGreaterThan(0);
    for (const request of packageRequests) {
      expect(request).toEqual({ method: "GET", runnerId: personal.id });
    }

    const member = await open(width);
    await mockRunners(member);
    const memberRequests: string[] = [];
    await member.route(packageApi, (route) => {
      memberRequests.push(route.request().url());
      return route.fulfill({ status: 403, json: { error: "Admin only" } });
    });
    await member.goto(detail(personal.id));
    await expect(member.getByRole("heading", { name: "Execution history" })).toBeVisible();
    await expect(member.getByRole("region", { name: "Packages", exact: true })).toHaveCount(0);
    expect(memberRequests).toEqual([]);
    await member.context().close();
    await page.context().close();
  }
  expect(errors).toEqual([]);
  console.log(
    `Read-only runner packages and GET-only requests verified at 1440px and 390px. Screenshots: ${out}`,
  );
}

try {
  if (args.includes("--alerts")) {
    await replaceWorkspaceRepositories(f.db, {
      workspaceId: "workspace",
      actorId: "admin",
      repositories: [{ repository: "acme/app", teamId: "team" }],
      now: Date.now(),
    });
    await verifyAlerts();
  } else if (args.includes("--costs")) await verifyCosts();
  else if (args.includes("--costs-settings")) await verifyCostsSettings();
  else if (issueCiOnly) {
    await prepareDashboard();
    await verifyIssueCi();
  } else if (args.includes("--issue-route")) {
    await prepareDashboard();
    await verifyIssueRoute();
  } else if (args.includes("--merge-ci")) await verifyMergeCi();
  else if (args.includes("--failover-context")) await verifyFailoverContext();
  else if (agentUpdatesOnly) await verifyAgentUpdates();
  else if (args.includes("--runner-packages")) await verifyRunnerPackages();
  else if (repositoriesOnly) await verifyRepositories();
  else {
    await prepareDashboard();
    await verifyAlerts();
    await verifyIssueLayout();
    await verifyIssueCi();
    await verifyIssuesList();
    if (screenshotsOnly) await captureDesignScreens();
    else {
      await verifyRunnerPackages();
      await verifyDashboard();
    }
  }
} finally {
  await browser.close();
  await f.close();
}

async function verifyMergeCi() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  const full = fullStatusFixture();
  full.generatedAt = "2026-12-08T07:22:00Z";
  full.mergeHistory = [];
  full.questions = [];
  full.verdicts = [];
  const issue = (id: string, title: string, state: StatusItem["state"]): StatusItem => ({
    ...full.items[0]!,
    id: `PAS-${id}`,
    title,
    state,
    blockers: [],
    owner: "Pascal",
    project: { id: "paws", name: "Paws fixes" },
    pr: null,
    runId: null,
  });
  const fixtures = [
    ["3492", "Release a queued item whose run stayed active with no work", "ci", 3244, 4, 9],
    ["3488", "Show runner setup progress on the item page", "ci", 3246, 1, 2],
    ["3491", "Skip Rulecheck when head equals base", "merging", 3243, 7, 1],
    ["3493", "Point cost exports to shared storage settings", "queued", 3245, 7, 1],
  ] as const;
  full.items = [
    ...fixtures.map(([id, title, mergePhase, number]) => ({
      ...issue(id, title, "merge_queue"),
      mergePhase,
      pr: { number, url: `https://github.com/acme/app/pull/${number}` },
    })),
    issue("3494", "Add the Waiting for CI step to the merge lane", "verifying"),
    issue("3495", "Show Waiting for CI on the item page", "running"),
    issue("3496", "Group the merge queue page by phase", "running"),
    issue("3474", "Read repository settings from paws.yaml", "awaiting_input"),
    issue("3497", "Mention the CI step in the Linear plan", "queued"),
  ];
  full.mergeQueue = fixtures.map(([id, , phase, , passed, minutes]): StatusMergeEntry => {
    const at = new Date(Date.parse(full.generatedAt) - minutes * 60_000).toISOString();
    return {
      itemId: `PAS-${id}`,
      repository: "acme/app",
      acceptedAt: at,
      enqueuedAt: at,
      position: phase === "ci" ? null : phase === "merging" ? 1 : 2,
      waitingFor: phase === "ci" ? "ci" : "ahead",
      detail: null,
      settings: { order: "queue", mainMoved: "ci", rule: null },
      steps: phase === "merging" ? [{ name: "GitHub CI", state: "done", detail: null }] : [],
      ...(phase === "ci"
        ? { ciWait: { head: null, startedAt: at, checks: [], passed, total: 7 } }
        : {}),
    };
  });

  for (const width of [1440, 390]) {
    const page = await open(width);
    await page.route(/\/api\/issues$/, (route) => route.fulfill({ json: issueList(full) }));
    await page.route(/\/api\/merge-queue$/, (route) => route.fulfill({ json: mergeQueueOf(full) }));
    await page.goto(f.origin + f.fill("/dashboard/merge-queue"));
    await expect(page.locator("[data-merge-counts]")).toHaveText(
      "2 waiting for CI · 1 ready · 1 merging",
    );
    await expect(page.locator(".merge-ci-progress")).toHaveText(["4 of 7", "1 of 7"]);
    await page.screenshot({ path: join(out, `merge-queue-ci-${width}x900.png`) });
    await page.goto(f.origin + f.fill("/dashboard/issues"));
    await expect(page.locator('[data-issue-group="ci"] .issue-detail')).toContainText([
      "4 of 7 checks · 9 min",
      "1 of 7 checks · 2 min",
    ]);
    await page.screenshot({ path: join(out, `issues-ci-${width}x900.png`) });
    await page.getByRole("button", { name: /Waiting for CI/ }).click();
    await expect(page.locator(".issue-row:visible")).toHaveCount(2);
    await page.route(/\/api\/overview$/, (route) => route.fulfill({ json: overviewOf(full) }));
    await page.goto(f.origin + f.fill("/dashboard"));
    await expect(page.locator(".overview-tally")).toContainText(
      "2 waiting for CI · 2 waiting to merge",
    );
    await page.screenshot({ path: join(out, `overview-ci-${width}x900.png`) });
    await page.context().close();
  }
  expect(errors).toEqual([]);
}

async function verifyCosts() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  const itemId = "01KABCDEF00000000000003098";
  const issueId = "PAS-3098";
  await insertQueuedItem(f.db, {
    id: itemId,
    sessionKey: "session-mine",
    title: "Add cost totals",
    now: Date.now() - 3_600_000,
  });
  await seed(
    f.db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIdentifier: issueId })
        .where(eq(q.t.workItem.id, itemId)),
    (q) =>
      q.orm.insert(q.t.agentUsage).values({
        id: itemId,
        commandId: itemId,
        workspaceId: "workspace",
        itemId,
        ownerUserId: "member",
        agent: "codex",
        reported: true,
        observedAt: Date.now(),
        currency: "USD",
        costMicros: 3_200_000n,
        totalTokens: 1_400_000,
      }),
  );
  for (const width of [1440, 390]) {
    const admin = width === 1440;
    const page = await open(width, admin ? f.adminCookie : f.cookie);
    await page.route("**/api/workspaces/github-connect", (route) =>
      route.fulfill({
        json: { status: "connected", canManage: admin, requiresSignIn: false, repositoryCount: 1 },
      }),
    );
    await page.route("**/api/costs?**", (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.has("item")) return route.continue();
      const total = {
        agent: {
          costs: [
            { currency: "USD", micros: 12_400_000 },
            { currency: "EUR", micros: 2_500_000 },
          ],
          totalTokens: 1_400_000,
          turns: 4,
          unreported: 1,
        },
        runner: { micros: 3_500_000 },
        vm: { micros: 1_100_000 },
      };
      if (params.has("kind"))
        return route.fulfill({ json: { total: { runner: { micros: 750_000 } }, entries: [] } });
      if (params.get("group") === "member") {
        return route.fulfill({
          json: {
            total,
            entries: [
              { ...total, key: "system", label: "System", runner: { micros: 9_000_000 } },
              { ...total, key: "01M7P35P72SJB1JDFPCXPPXWX8", label: "Ada" },
              { ...total, key: null },
              { ...total, key: "member-2" },
            ],
          },
        });
      }
      if (params.get("group") === "item") {
        return route.fulfill({
          json: { total, entries: [{ ...total, key: issueId, label: "Add cost totals" }] },
        });
      }
      const day = Date.parse(params.get("to")!);
      const daily = [0, 1, 3, 5, 6, 9, 12, 16, 20, 25].map((offset) => {
        const factor = ((offset % 5) + 2) / 8;
        return {
          key: new Date(day - offset * 86_400_000).toISOString().slice(0, 10),
          agent: {
            ...total.agent,
            costs: total.agent.costs.map(({ currency, micros }) => ({
              currency,
              micros: micros * factor,
            })),
            totalTokens: 140_000,
          },
          runner: { micros: total.runner.micros * factor },
          vm: { micros: total.vm.micros * factor },
        };
      });
      const entries =
        params.get("group") === "day"
          ? daily.filter(({ key }) => key >= params.get("from")!)
          : [
              {
                key: "Maintenance",
                agent: { costs: [], turns: 1, unreported: 1, totalTokens: 0 },
                runner: { micros: 0 },
                vm: { micros: 0 },
              },
              { ...total, key: "Release", ...(!admin ? { scope: "project" } : {}) },
            ];
      return route.fulfill({ json: { total, entries } });
    });
    const requestFor = (group: string, days: number) =>
      page.waitForRequest((request) => {
        const url = new URL(request.url());
        const from = Date.parse(url.searchParams.get("from") ?? "");
        const to = Date.parse(url.searchParams.get("to") ?? "");
        return (
          url.pathname === "/api/costs" &&
          url.searchParams.get("group") === group &&
          !url.searchParams.has("kind") &&
          to - from === (days - 1) * 86_400_000
        );
      });
    await page.goto(`${f.origin}/dashboard`);
    if (!admin) await page.getByRole("button", { name: "Open navigation" }).click();
    const first = requestFor("day", 30);
    await page.getByRole("link", { name: "Costs", exact: true }).click();
    await first;
    await expect(page).toHaveURL(/\/dashboard\/costs$/);
    await expect(page.getByRole("tab", { name: "Settings" })).toHaveCount(admin ? 1 : 0);
    const group = page.getByRole("combobox", { name: "Group by" });
    await expect(group.locator("option")).toHaveText([
      "Day",
      "Project",
      "Repository",
      "Agent",
      "Model",
      "Issue",
      "Kind",
      ...(admin ? ["Member", "Account", "Runner"] : []),
    ]);
    const totals = page.locator('dl[aria-label="Cost totals"]');
    await expect(totals).toContainText("$12.40");
    await expect(totals).toContainText("EUR 2.50");
    await expect(totals).toContainText("1.4M");
    await expect(page.getByText("Unused runner time · $0.75")).toHaveCount(admin ? 1 : 0);
    for (const currency of ["USD", "EUR"])
      await expect(
        page.getByRole("img", { name: new RegExp(`stacked cost bars in ${currency}`) }),
      ).toBeVisible();
    const table = page.getByRole("table", { name: "Cost breakdown" });
    await expect(table).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: join(out, `costs-${width}.png`), animations: "disabled" });
    if (admin) {
      await group.selectOption("member");
      await expect(table.getByRole("rowheader")).toHaveText([
        "Unassigned",
        "Ada",
        "member-2",
        "System",
      ]);
      await page.screenshot({
        path: join(out, `costs-member-${width}.png`),
        animations: "disabled",
      });
    }
    await group.selectOption("item");
    const issueRow = table.getByRole("rowheader", { name: `${issueId} · Add cost totals` });
    await expect(issueRow.getByRole("link", { name: issueId })).toHaveAttribute(
      "href",
      `/dashboard/issues/${issueId}`,
    );
    const project = requestFor("project", 30);
    await group.selectOption("project");
    await project;
    await expect(table.getByRole("rowheader").first()).toContainText("Release");
    await expect(table.getByText("Project total")).toHaveCount(admin ? 0 : 1);
    await expect(table.getByRole("cell", { name: "Not reported", exact: true })).toHaveCount(2);
    await expect(page.getByRole("heading", { name: "Daily costs" })).toHaveCount(0);
    const short = requestFor("project", 7);
    await page.getByRole("combobox", { name: "Date range" }).selectOption("7");
    await short;

    await page.goto(`${f.origin}/dashboard/issues/${issueId}`);
    await expect(page.locator("#issue-costs")).toHaveText(
      "Costs: agent $3.20 · runner $0.00 · VM $0.00 · 1.4M tokens",
    );
    await expect(page.locator("#issue-costs")).toBeVisible();
    await page.screenshot({ path: join(out, `issue-costs-${width}.png`) });
    const empty = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get("item") === "PAS-1",
    );
    await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
    expect((await (await empty).json()).entries).toEqual([]);
    await expect(page.locator("#issue-costs")).toBeHidden();
    await page.context().close();
  }
  expect(errors).toEqual([]);
  console.log(`Costs and issue summary verified at 1440px and 390px. Screenshots in ${out}`);
}

async function verifyCostsSettings() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  for (const width of [1440, 390]) {
    const page = await open(width, f.adminCookie);
    await page.route("**/api/workspaces/github-connect", (route) =>
      route.fulfill({
        json: { status: "connected", canManage: true, requiresSignIn: false, repositoryCount: 1 },
      }),
    );
    const prices = "/api/settings/runner-prices";
    const s3 = "/api/settings/cost-export";
    const runner = { runnerId: "r1", name: "Build runner", monthlyUsd: 99 };
    let storageKind: "local" | "s3" = "s3";
    await page.route("**/api/settings/storage", (route) =>
      route.fulfill({ json: { kind: storageKind } }),
    );
    let csrfToken: string | null = null;
    const expectWrite = (route: Route, method: string) => {
      expect(route.request().method()).toBe(method);
      expect(route.request().headers()["x-paws-csrf"] === csrfToken).toBe(true);
      return route.request().postDataJSON();
    };
    let monthlyUsd: number | null = 125.5;
    await page.route(`**${prices}`, (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { runners: [runner] } });
      const saved = { runnerId: runner.runnerId, monthlyUsd };
      expect(expectWrite(route, "PUT")).toEqual(saved);
      return route.fulfill({ json: saved });
    });
    await page.route(`**${s3}`, (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { enabled: true } });
      expect(expectWrite(route, "PUT")).toEqual({ enabled: false });
      return route.fulfill({ json: { enabled: false } });
    });
    const from = "2026-10-01";
    const to = "2026-10-14";
    const run = {
      id: "run",
      trigger: "manual",
      fromDay: from,
      toDay: to,
      status: "ok",
      rows: 24,
      files: 28,
      error: null,
    };
    await page.route(`**${s3}/runs`, (route) =>
      route.fulfill({
        json: {
          runs: [
            { ...run, id: "prior", trigger: "schedule", status: "failed", error: "Access denied" },
          ],
        },
      }),
    );
    await page.route(`**${s3}/check`, (route) => {
      expectWrite(route, "POST");
      return route.fulfill({
        status: 502,
        json: { ok: false, error: "S3 denied the connection check." },
      });
    });
    await page.route(`**${s3}/run`, (route) => {
      expect(expectWrite(route, "POST")).toEqual({ from, to });
      return route.fulfill({ json: run });
    });

    await page.goto(`${f.origin}/dashboard/costs`);
    csrfToken = await page.locator('meta[name="paws-csrf"]').getAttribute("content");
    await page.getByRole("tab", { name: "Settings" }).click();
    const price = page.getByRole("spinbutton", { name: "Build runner" });
    const savePrice = page
      .getByRole("form", { name: "Build runner" })
      .getByRole("button", { name: "Save" });
    await expect(price).toHaveValue("99");
    await price.fill("125.50");
    await savePrice.click();
    await expect(price).toHaveValue("125.5");
    monthlyUsd = null;
    await price.fill("");
    await savePrice.click();
    await expect(savePrice).toBeEnabled();

    const save = page.getByRole("button", { name: "Save export settings" });
    const form = page.getByRole("form", { name: "Daily export settings" });
    await expect(form.locator("input")).toHaveCount(1);
    const toggle = form.getByRole("switch", { name: "Enabled" });
    const storageLink = form.getByRole("link", { name: "Settings › Storage" });
    await expect(storageLink.locator("..")).toHaveText(
      "Exports go to paws/costs/ in the storage bucket set in Settings › Storage.",
    );
    await toggle.uncheck();
    await save.click();
    await expect(page.getByText("Export settings saved.")).toBeVisible();
    await page.getByRole("button", { name: "Check connection" }).click();
    await expect(page.getByRole("alert")).toHaveText("S3 denied the connection check.");

    await page.getByLabel("From day").fill(from);
    await page.getByLabel("To day").fill("2027-01-01");
    const submit = page.getByRole("button", { name: "Export now" });
    await submit.click();
    await expect(page.getByText("Choose a range of 1 to 92 days in UTC.")).toBeVisible();
    await page.getByLabel("To day").fill(to);
    await submit.click();
    const history = page.getByRole("table", { name: "Latest export runs" });
    await expect(history.getByRole("row").nth(1)).toContainText("Manual");
    await expect(history.getByRole("row").nth(1)).toContainText("Succeeded");
    await page.getByRole("tab", { name: "Settings" }).scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: join(out, `costs-settings-${width}.png`) });
    storageKind = "local";
    await page.unroute(`**${s3}/check`);
    await page.goto(`${f.origin}/dashboard/costs`);
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(toggle).toBeDisabled();
    await expect(form.getByRole("alert")).toHaveText(
      "Cost export needs S3 storage: set PAWS_S3_* or Settings › Storage.",
    );
    await page.screenshot({ path: join(out, `costs-settings-local-${width}.png`) });
    await storageLink.click();
    await expect(page.getByRole("heading", { name: "Storage", exact: true })).toBeVisible();
    await page.context().close();
  }
  expect(errors).toEqual([]);
  console.log(`Costs settings verified at 1440px and 390px. Screenshots in ${out}`);
}

async function verifyIssueCi() {
  const { ciRuns, verdict } = issueCiFixture();
  for (const width of [1440, 390]) {
    const page = await open(width);
    await page.route("**/api/issues/PAS-1", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), ciRuns, verdicts: [{ ...verdict, itemId: "PAS-1" }] },
      });
    });
    await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
    const ci = page.getByRole("region", { name: "CI", exact: true });
    await expect(ci.getByText("test/export-worker.test.ts:124")).toBeVisible();
    await expect(ci.getByText("Running", { exact: true })).toBeVisible();
    await expect(ci.getByRole("link", { name: "View on GitHub" }).first()).toHaveAttribute(
      "href",
      ciRuns[0]!.url,
    );
    const closeout = page.getByRole("region", { name: "Closeout" });
    await expect(closeout).toContainText("CI already failed on this head, see CI below.");
    await closeout.evaluate((section) => section.scrollIntoView({ block: "start" }));
    expect(await ci.evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(true);
    await page.screenshot({ path: join(out, `issue-ci-${width}x900.png`) });
    await page.context().close();
  }
  expect(errors).toEqual([]);
}

async function verifyIssueRoute() {
  const route = {
    name: "docs",
    preset: "cheap",
    reasons: ["only docs paths"],
    reviewSkipped: true,
  };
  for (const width of [1440, 390]) {
    const page = await open(width);
    await page.route("**/api/issues/PAS-1", async (r) => {
      const json = await (await r.fetch()).json();
      const runs = json.runs.map((run: object) => ({ ...run, route }));
      await r.fulfill({ json: { ...json, runs } });
    });
    await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
    const rail = page.getByRole("complementary", { name: "Issue properties" });
    await expect(rail).toContainText("docs (preset cheap)");
    await expect(rail).toContainText("Independent review skipped when the change fits the route");
    await rail.getByText("docs (preset cheap)").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, `issue-route-${width}.png`) });
    await page.context().close();
  }
  expect(errors).toEqual([]);
}

async function verifyFailoverContext() {
  await replaceWorkspaceRepositories(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [{ repository: "acme/app", teamId: "team" }],
    now: Date.now(),
  });
  for (const width of [1440, 390]) {
    const page = await open(width, f.adminCookie);
    await page.route("**/api/runners/models", (route) => route.fulfill({ json: { catalogs: [] } }));
    await page.goto(`${f.origin}/dashboard/workspace/agents`);
    const group = page.getByRole("radiogroup", { name: "When work moves to another agent" });
    await group.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, `settings-agents-failover-${width}.png`) });
    await group.getByText("Full conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByText(/Agent settings saved/)).toBeVisible();
    const member = await open(width);
    await member.goto(`${f.origin}/dashboard/workspace/agents`);
    await expect(member.getByText("Full conversation", { exact: true })).toBeVisible();
    await expect(member.locator("#agent-settings-form")).toHaveCount(0);
    await member.screenshot({ path: join(out, `settings-agents-member-${width}.png`) });
  }
  expect(errors).toEqual([]);
}

async function verifyIssueLayout() {
  for (const width of [1440, 1024, 390]) {
    current = `issue-layout@${width}`;
    const page = await open(width);
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(f.origin + f.fill("/dashboard/issues/PAS-1"));
    const frame = page.locator(".issue-page");
    const document = frame.locator(".issue-document");
    const rail = frame.getByRole("complementary", { name: "Issue properties" });
    await expect(document.getByRole("heading", { name: "Fixture PAS-1" })).toBeVisible();
    await expect(rail).toBeVisible();
    await page.evaluate(() => window.document.fonts.ready.then(() => undefined));
    const frameBox = (await frame.boundingBox())!;
    const documentBox = (await document.boundingBox())!;
    const railBox = (await rail.boundingBox())!;
    expect(documentBox.x).toBeCloseTo(frameBox.x);
    if (width === 390) {
      expect(documentBox.width).toBeCloseTo(frameBox.width);
      expect(railBox.y).toBeCloseTo(documentBox.y + documentBox.height);
    } else {
      expect(documentBox.width).toBeGreaterThanOrEqual(520);
      expect(railBox.width).toBeCloseTo(240);
      expect(railBox.x).toBeCloseTo(documentBox.x + documentBox.width);
      expect(railBox.x + railBox.width).toBeCloseTo(frameBox.x + frameBox.width);
    }
    const [leftInset, rightInset] = await document.evaluate((element) => {
      const { paddingLeft, paddingRight } = getComputedStyle(element);
      return [parseFloat(paddingLeft), parseFloat(paddingRight)] as const;
    });
    for (const selector of [
      ".issue-heading",
      ".issue-id-row",
      ".journey-activity",
      ".journey-stepper",
      ".issue-blocking",
    ]) {
      const box = (await document.locator(selector).boundingBox())!;
      expect(box.x, selector).toBeCloseTo(documentBox.x + leftInset);
      expect(box.width, selector).toBeCloseTo(documentBox.width - leftInset - rightInset);
    }
    await page.screenshot({ path: join(out, `issue-layout-${width}x900.png`) });
    await page.context().close();
  }
}

async function verifyIssuesList() {
  const snapshot = issueList(fullStatusFixture());
  const audit = { id: "linear-audit", name: "Audit log export" };
  const linui = { id: "linear-linui", name: "LinUI" };
  const hardening = { id: "linear-runner", name: "Runner hardening" };
  const search = { id: "linear-search", name: "Dashboard search" };
  const at = (minutes: number) =>
    new Date(Date.parse(snapshot.generatedAt) - minutes * 60_000).toISOString();
  const person = (question: string, minutes: number): IssueListItem["doing"] => ({
    kind: "person",
    runners: [],
    question,
    since: at(minutes),
  });
  const running: IssueListItem["doing"] = { kind: "running", runners: ["agentbox"], since: null };
  snapshot.issues = [
    {
      id: "PAS-103",
      ownerId: "admin",
      title: "Signed URL delivery",
      state: "awaiting_input",
      project: audit,
      agent: "Claude",
      doing: person("How long should export links stay valid?", 14),
    },
    {
      id: "PAS-100",
      ownerId: "member",
      title: "Retention policy enforcement job",
      state: "needs_human",
      project: audit,
      agent: "Claude",
      doing: person("Closeout exhausted 3/3 · unit failing", 95),
    },
    {
      id: "PAS-3016",
      title: "LinUI: ship schema-only GraphQL models for issues and cycles",
      state: "awaiting_input",
      project: linui,
      agent: "Claude",
      doing: person("Ship schema-only?", 52),
    },
    {
      id: "PAS-2432",
      title: "Run the probe collector under a workspace agent account",
      state: "awaiting_input",
      project: hardening,
      agent: "Claude",
      doing: person("Choose option A, B or C", 180),
    },
    {
      id: "PAS-2119",
      title: "Find out how the five largest Paws tables are pruned",
      state: "needs_human",
      project: hardening,
      agent: "Claude",
      doing: person("Drop unread runner events?", 1440),
    },
    {
      id: "PAS-102",
      title: "CSV / JSON formatters",
      state: "running",
      project: null,
      agent: "Gemini",
      doing: running,
      activeMs: 52 * 60_000,
    },
    {
      id: "PAS-3015",
      title: "LinUI: wire the Linear OAuth client ID into local config",
      state: "running",
      project: linui,
      agent: "Claude",
      doing: running,
      activeMs: 34 * 60_000,
    },
    {
      id: "PAS-3029",
      title: "LinUI: poll Linear once a minute and merge the delta",
      state: "verifying",
      project: linui,
      agent: "Codex",
      doing: { kind: "running", runners: [], since: null },
      activeMs: 6 * 60_000,
    },
    {
      id: "PAS-101",
      title: "Export job worker",
      state: "merge_queue",
      project: audit,
      agent: "Codex",
      pullNumber: 479,
    },
    {
      id: "PAS-2366",
      title: "Enroll issue VMs automatically with a narrow identity",
      state: "merge_queue",
      project: hardening,
      agent: "Codex",
      pullNumber: 2481,
    },
    {
      id: "PAS-104",
      title: "Admin export UI",
      state: "queued",
      project: audit,
      agent: "Gemini",
      blockers: ["PAS-101", "PAS-102", "PAS-103"],
    },
    {
      id: "PAS-3018",
      title: "LinUI: sign in with PKCE through the https callback",
      state: "queued",
      project: linui,
      agent: "Codex",
      blockers: ["PAS-3015"],
    },
    {
      id: "PAS-3032",
      title: "LinUI: inbox view with keyboard triage",
      state: "queued",
      project: linui,
      agent: "Claude",
      blockers: ["PAS-3028", "PAS-3029"],
    },
    ...[
      [2478, "Extend the ⌘K palette into a global search of settings, issues and PRs", "Claude"],
      [2476, "Add a search field to settings and workspace pages", "Codex"],
      [2475, "Add a text search to the merge queue", "Claude"],
      [2470, "Add a text search to the issues list", "Claude"],
      [2469, "Show linked pull requests in search", "Codex"],
      [2468, "Make settings discoverable from the command palette", "Claude"],
    ].map(([number, title, agent], index) => ({
      id: `PAS-${number}`,
      title: String(title),
      state: "merged" as const,
      project: search,
      agent: String(agent),
      pullNumber: Number(number),
      finishedAt: at((index + 1) * 60),
    })),
  ].map((item): IssueListItem => ({ blockers: [], ...item }) as IssueListItem);

  for (const width of [1440, 390]) {
    current = `grouped-issues@${width}`;
    const page = await open(width, f.adminCookie);
    await page.route(/\/api\/issues(?:\?.*)?$/, (route) => route.fulfill({ json: snapshot }));
    await page.goto(f.origin + f.fill("/dashboard/issues"));
    const rows = page.locator(".issue-row:visible");
    const groups = page.locator("[data-issue-group] .ds-group");
    const tabs = page.locator("[data-issue-filter]");
    await expect(groups).toHaveText([
      "Needs you5",
      "In flight2",
      "Closeout1",
      "Merge queue2",
      "Queued3",
      "Done6",
    ]);
    await expect(tabs).toHaveText(["All19", "Active5", "Waiting for CI0", "Needs you5", "Done6"]);
    await expect(rows).toHaveCount(17);
    await expect(rows.first()).toHaveCSS("height", "32px");
    await expect(page.locator(".issue-grid .ds-column-head")).toHaveCSS("position", "sticky");
    if (width === 1440)
      await expect(page.locator(".issue-list .ds-toolbar")).toHaveCSS("height", "44px");
    const title = page.locator('[data-issue-id="PAS-2478"] .issue-title');
    await expect(title).toHaveAttribute("title", snapshot.issues[13]!.title);
    await expect(title.locator("a")).toHaveCSS("text-overflow", "ellipsis");
    await expect(title.locator("a")).toHaveCSS("white-space", "nowrap");
    await page.keyboard.press("j");
    await expect(rows.first().locator("[data-issue-open]")).toBeFocused();
    await page.keyboard.press("x");
    await expect(rows.first()).toHaveAttribute("data-selected", "true");
    await page.keyboard.press("j");
    await expect(rows.nth(1).locator("[data-issue-open]")).toBeFocused();
    await page.keyboard.press("k");
    await expect(rows.first().locator("[data-issue-open]")).toBeFocused();
    await rows.first().locator("[data-issue-open]").blur();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: join(out, `issues-grouped-${width}.png`) });

    await page.getByRole("button", { name: "Show 2 more…" }).click();
    await expect(rows).toHaveCount(19);
    const field = page.getByRole("searchbox", { name: "Filter issues" });
    await field.fill("signed");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-selected", "true");
    await field.fill("");
    await expect(rows).toHaveCount(19);
    await page.getByRole("button", { name: "Show fewer" }).click();
    await expect(rows).toHaveCount(17);
    await page.getByRole("button", { name: "+ Project", exact: true }).click();
    await page.getByLabel("Filter by project").selectOption(audit.id);
    await page.getByRole("button", { name: "+ Agent", exact: true }).click();
    await page.getByLabel("Filter by agent").selectOption("Claude");
    await tabs.filter({ hasText: "Needs you" }).click();
    await page.keyboard.press("/");
    await expect(field).toBeFocused();
    await field.fill("signed");
    await expect(rows).toHaveCount(1);
    await expect(page).toHaveURL(
      /state=needs.*project=linear-audit.*agent=Claude.*q=signed|project=linear-audit.*agent=Claude.*state=needs.*q=signed/,
    );
    const first = snapshot.issues[0]!;
    const original = first.title;
    first.title += " and expiration";
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(rows.locator(".issue-title")).toHaveText(first.title);
    first.title = original;
    await expect(field).toBeFocused();
    await field.blur();
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
    await page.locator("#content").focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/issues\?/);
    await page.keyboard.press("j");
    await expect(rows.first().locator("[data-issue-open]")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/issues\/PAS-103$/);
    await page.goto(f.origin + f.fill("/dashboard/issues"));
    await expect(rows.first()).toBeVisible();
    await page.keyboard.press("g");
    await page.keyboard.press("m");
    await expect(page).toHaveURL(/\/merge-queue$/);

    await page.goto(f.origin + f.fill("/dashboard/issues"));
    const everyone = page.getByRole("button", { name: "Everyone", exact: true });
    const mine = page.getByRole("button", { name: "Mine", exact: true });
    await expect(everyone).toHaveAttribute("aria-pressed", "true");
    await expect(mine).toHaveCSS("height", "28px");
    await mine.click();
    await expect(mine).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL(/\/issues\?owner=mine$/);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-issue-id", "PAS-103");
    await expect(groups.first()).toHaveText("Needs you1");
    await expect(tabs.nth(3)).toHaveText("Needs you1");
    await page.screenshot({ path: join(out, `issues-mine-${width}.png`) });
    await page.goto(f.origin + f.fill("/dashboard/issues"));
    await expect(mine).toHaveAttribute("aria-pressed", "true");
    await page.goto(f.origin + f.fill("/dashboard/issues?owner=all"));
    await expect(everyone).toHaveAttribute("aria-pressed", "true");
    await expect(rows).toHaveCount(17);
    await field.fill("retention");
    await expect(rows.first()).toHaveAttribute("data-issue-id", "PAS-100");
    await field.fill("");
    await everyone.click();
    await expect(page).toHaveURL(/\/issues$/);

    const member = await open(width);
    await member.route(/\/api\/issues(?:\?.*)?$/, (route) => route.fulfill({ json: snapshot }));
    await member.goto(f.origin + f.fill("/dashboard/issues?owner=mine"));
    await expect(member.locator(".issue-row:visible")).toHaveCount(1);
    await expect(member.locator(".issue-row:visible")).toHaveAttribute("data-issue-id", "PAS-100");
    await member.context().close();
    await page.context().close();
  }
  expect(errors).toEqual([]);
}

async function captureDesignScreens() {
  for (const width of [1440, 390]) {
    const page = await open(width, f.adminCookie);
    const now = new Date(2026, 11, 2, 20, 35).getTime();
    const accounts = [
      {
        ...AGENT_ACCOUNTS[0],
        label: "Pascal · Max",
        credential: { refreshedAt: now - 120_000, runner: "agentbox" },
        usage: {
          observedAt: now - 120_000,
          limits: [
            {
              window: "5-hour",
              usedPercent: 62,
              resetsAt: new Date(2026, 11, 2, 22, 35).getTime(),
            },
            {
              window: "Weekly",
              usedPercent: 41,
              resetsAt: new Date(2026, 11, 4, 20, 35).getTime(),
            },
          ],
        },
      },
      {
        ...AGENT_ACCOUNTS[2],
        auth: undefined,
        label: "Pascal · Pro",
        usage: {
          observedAt: now - 60_000,
          limits: [
            { window: "5-hour", usedPercent: 12, resetsAt: new Date(2026, 11, 2, 23, 5).getTime() },
          ],
        },
      },
    ];
    await page.route("**/api/runners", (route) =>
      route.fulfill({ json: { runners: [{ id: "R1", name: "agentbox", ownerUserId: "admin" }] } }),
    );
    await page.route("**/api/runners/agent-accounts", (route) =>
      route.fulfill({ json: { canManage: true, accounts } }),
    );
    await page.route("**/api/settings/merging", (route) => route.fulfill({ json: mergingFixture }));
    for (const [name, path, heading] of [
      ["overview", "/", "Overview"],
      ["issues", "/dashboard/issues", "Issues"],
      ["issue", "/dashboard/issues/PAS-1", "Issues"],
      ["settings-agent-accounts", "/dashboard/settings/agent-accounts", "Agent accounts"],
      ["settings-merging", "/dashboard/workspace/merging", "Merging"],
    ] as const) {
      if (name === "settings-agent-accounts") await page.clock.setFixedTime(now);
      if (name === "settings-merging") await page.clock.setFixedTime(Date.now());
      await page.goto(f.origin + f.fill(path));
      await expect(page.locator("#content h1").first()).toHaveText(heading);
      if (name === "settings-agent-accounts") {
        await expect(page.locator('[data-account-id] [aria-label="Runners"]')).toHaveCount(0);
        await expect(page.getByText("Sign-in not reported")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
        await expect(page.locator('#agent-account-add option[value="claude"]')).toHaveCount(0);
        await expect(page.getByRole("progressbar")).toHaveCount(3);
        await expect(page.getByRole("button", { name: "Manage Pascal · Max" })).toBeVisible();
      }
      if (name === "settings-merging") await expect(page.locator("#default-order")).toBeVisible();
      const fontsReady = await page.evaluate(async () => {
        const results = await Promise.all([
          document.fonts.load('400 13px "Inter"'),
          document.fonts.load('500 12px "Geist Mono"'),
        ]);
        await document.fonts.ready;
        return results.every(
          (faces) => faces.length > 0 && faces.every((face) => face.status === "loaded"),
        );
      });
      expect(fontsReady).toBe(true);
      if (width === 1440) await expect(page.locator(".ds-sidebar")).toHaveCSS("width", "216px");
      await expect(page.locator(".ds-topbar")).toHaveCSS("height", "44px");
      await page.screenshot({ path: join(out, `${name}-${width}x900.png`) });
      if (name === "settings-agent-accounts") {
        await expect(page.locator(".meter").first()).toHaveCSS("height", "4px");
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await page.keyboard.press("j");
        await expect(page.locator("#account-row-A1")).toBeFocused();
        await page.keyboard.press("j");
        await expect(page.locator("#account-row-A3")).toBeFocused();
        await page.keyboard.press("k");
        await expect(page.locator("#account-row-A1")).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("button", { name: "Close Pascal · Max" })).toBeVisible();
        await expect(
          page.locator('[data-account-id="A1"] .acct-panel [data-account-status]'),
        ).toHaveText(/^Refreshed .+ by agentbox$/);
        await page.keyboard.press("n");
        await expect(page.locator("#agent-account-add select[name=agent]")).toBeFocused();
        await page.locator("[data-account-add-cancel]").click();
        await page.keyboard.press("?");
        const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
        await expect(help).toContainText("add account");
        await page.keyboard.press("Escape");
        await expect(help).toBeHidden();
        if (width === 1440) {
          await page.keyboard.press("/");
          await expect(page.getByRole("searchbox", { name: "Search settings" })).toBeFocused();
        }
      }
    }
    await page.context().close();
  }
  expect(errors).toEqual([]);
  console.log(`Captured dashboard screenshots in ${out}`);
}

async function verifyDashboard() {
  for (const width of [1440, 390]) {
    const page = await open(width);
    const resources = (seen: Request[]) => [
      ...new Set(seen.map((request) => request.path.split("?")[0])),
    ];
    const pages: Array<[string, string, string, string[]]> = [
      ["overview", "/", "Overview", ["/api/overview"]],
      ["issues", "/dashboard/issues", "Issues", ["/api/issues", "/api/merge-queue"]],
      ["issue", "/dashboard/issues/PAS-1", "Issues", ["/api/issues/PAS-1"]],
      ["questions", "/dashboard/questions", "Questions", ["/api/questions"]],
      ["question", "/dashboard/questions/q-PAS-1", "Questions", ["/api/questions/q-PAS-1"]],
      ["merge-queue", "/dashboard/merge-queue", "Merge queue", ["/api/merge-queue"]],
      ["evidence", "/dashboard/evidence", "Evidence", ["/api/evidence"]],
      [
        "evidence-file",
        "/dashboard/evidence/{evidence}",
        "PAS-1.png",
        [`/api/evidence/${f.evidence["PAS-1"]}/metadata`],
      ],
    ];
    for (const [name, path, heading, expected] of pages) {
      const seen = await visit(page, width, name, path, heading);
      if (name === "issue")
        await expect(page.locator("[data-follow-up]")).toHaveText([
          /PAS-3\s*Fixture PAS-3\s*In merge queue/,
          "PAS-4",
          /PAS-9.*In Linear, not handed to Paws/,
        ]);
      const read = resources(seen).filter((resource) => PAGE_RESOURCE.test(resource));
      expect([name, read]).toEqual([name, expected]);
      const loads = seen.filter((request) => request.path === expected[0]).length;
      if (name.startsWith("evidence")) expect([name, loads]).toEqual([name, 1]);
      else expect([name, loads > 1]).toEqual([name, true]);
    }
    const palette = await visit(page, width, "palette", "/", "Overview");
    const opened = requests.length;
    expect(resources(palette).filter((resource) => PAGE_RESOURCE.test(resource))).toEqual([
      "/api/overview",
    ]);
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Jump to" }).fill("fixture");
    await expect(page.getByRole("option", { name: /PAS-1\s*Fixture PAS-1/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /^#\d+ Fixture PAS-\d/ }).first()).toBeVisible();
    await page.screenshot({ path: join(out, `palette-search-${width}.png`) });
    const searched = resources(requests.slice(opened)).filter((resource) =>
      /^\/api\/(issues|merge-queue)$/.test(resource),
    );
    expect(searched.sort()).toEqual(["/api/issues", "/api/merge-queue"]);
    await page.keyboard.press("Escape");
    await visit(page, width, "results-queued", "/dashboard/issues/PAS-5", "Issues");
    await expect(page.locator("#results-heading")).toHaveCount(0);
    await visit(page, width, "results-open", "/dashboard/issues/PAS-1", "Issues");
    await expect(page.locator("[data-result-pull]")).toContainText(/#12\s*Fixture PAS-1.*Open/i);
    await expect(page.locator("[data-follow-up-pull]")).toHaveText(["#13"]);
    await visit(page, width, "results-merged", "/dashboard/issues/PAS-6", "Issues");
    await expect(page.locator("[data-result-pull]")).toContainText(/#14\s*Fixture PAS-6.*Merged/i);
    await expect(page.locator("[data-result-follow-ups]")).toHaveCount(0);
    await visit(page, width, "history", "/dashboard/issues/PAS-7", "Issues");
    const history = page.locator('section[aria-label="History"]');
    await expect(history.locator(".history-list [role=listitem] > span:nth-child(3)")).toHaveText([
      /Started$/,
      /Closeout round 1: sent back for Closeout findings$/,
      /Closeout round 2: asked a person$/,
      /Asked: rule approval · answered \d\d:\d\d$/,
      /Closeout round 3: accepted$/,
      /Opened pull request #15$/,
    ]);
    await expect(page.locator('section.issue-fold[aria-label="Timeline"]')).toHaveCount(0);
    await expect(page.locator('section.issue-fold[aria-label="Fix rounds"]')).toHaveCount(0);
    await history.screenshot({ path: join(out, `history-${width}.png`) });
    await history.getByRole("button", { name: /^Every event \(\d+\)/ }).click();
    await expect(history.locator('[data-log^="activity-"]')).toBeVisible();
    await history.screenshot({ path: join(out, `history-every-event-${width}.png`) });
    const admin = await open(width, f.adminCookie);
    let groupingTime = "06:00";
    await admin.route("**/api/settings/findings", async (route) => {
      if (route.request().method() === "PUT")
        groupingTime = route.request().postDataJSON().groupingTime;
      await route.fulfill({ json: { grouping: true, groupingTime } });
    });
    await visit(admin, width, "findings-editable", "/dashboard/findings", "Findings");
    await admin.locator("#grouping-time").fill("13:45");
    await admin.getByRole("button", { name: "Save time", exact: true }).click();
    await expect(admin.locator("[data-findings-message]")).toContainText("Grouping time saved.");
    await admin.screenshot({ path: join(out, `findings-editable-${width}.png`), fullPage: true });
    await admin.route("**/api/runners", (route) =>
      route.fulfill({ json: { runners: [], serverVersion: null, workspaceReady: true } }),
    );
    let offProviders: string[] = [];
    await admin.route("**/api/settings/vm-sizes", async (route) => {
      if (route.request().method() === "PUT")
        offProviders = route.request().postDataJSON().offProviders;
      await route.fulfill({ json: { provider: "boat", offProviders } });
    });
    await visit(admin, width, "runners-editable", "/dashboard/runners", "Runners");
    await expect(admin.locator("[data-vm-size]")).toHaveCount(0);
    const vmRunner = "01JRRNNER0000000000000000A";
    let issueVmLimits = { perMember: 2, workspaceMax: 10, deleteAfterHours: 1 };
    let vmGrant: Record<string, unknown> | null = null;
    let vmHost = {
      runnerId: vmRunner,
      vmHost: true,
      settings: { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30, reserveVcpus: 4, reserveMemoryGb: 8 },
      slots: { slots: 6, reason: "cpu" },
    };
    const vmRunners = (route: Route) =>
      route.fulfill({ json: { runners: [{ id: vmRunner, name: "goldbox" }] } });
    await admin.route("**/api/runners", vmRunners);
    await admin.route("**/api/settings/issue-vm", async (route) => {
      const body = route.request().method() === "PUT" ? route.request().postDataJSON() : null;
      if (body && body.workspaceMax > 500) {
        const error = "issue_vm.workspace_max must be a whole number from 1 to 500";
        await route.fulfill({ status: 400, json: { error } });
        return;
      }
      if (body) issueVmLimits = body;
      await route.fulfill({ json: issueVmLimits });
    });
    await admin.route("**/api/settings/issue-vm/members", (route) => {
      const limit = (vmGrant?.limit as number | undefined) ?? issueVmLimits.perMember;
      const robin = { userId: "user-2", name: "Robin Example", role: "member", limit };
      const inUse = { creating: 0, awake: 1, asleep: 1, total: 2 };
      const members = [{ ...robin, inUse, grant: vmGrant }];
      return route.fulfill({ json: { defaultLimit: issueVmLimits.perMember, members } });
    });
    await admin.route("**/api/settings/issue-vm/grants**", async (route) => {
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : null;
      vmGrant = body && { id: "01GRANT", ...body, endsAt: Date.parse(body.endsAt) };
      await route.fulfill({ status: body ? 201 : 200, json: { grant: vmGrant } });
    });
    await admin.route(`**/api/runners/${vmRunner}/vm-host`, async (route) => {
      if (route.request().method() === "PUT") {
        const settings = route.request().postDataJSON();
        const slots = { slots: Math.floor(12 / settings.vmVcpus), reason: "cpu" };
        vmHost = { ...vmHost, settings, slots };
      }
      await route.fulfill({ json: vmHost });
    });
    await visit(admin, width, "issue-vms", "/dashboard/workspace/issue-vms", "Issue VMs");
    await expect(admin.locator("#issue-vm-settings details[open]")).toHaveCount(0);
    await expect(admin.getByText("Deleted after 1 hour", { exact: true })).toBeVisible();
    await admin.screenshot({ path: join(out, `issue-vms-summary-${width}.png`), fullPage: true });
    await expect(admin.locator("#issue-vm-settings [role=switch]:not([data-vm-on])")).toHaveCount(
      0,
    );
    await admin.locator("#issue-vm-limits-edit > summary").click();
    await expect(admin.getByLabel("Delete a sleeping VM after (hours)")).toHaveAttribute(
      "max",
      "1440",
    );
    await admin.locator("#issue-vm-workspaceMax").fill("900");
    await admin.getByRole("button", { name: "Save limits", exact: true }).click();
    await expect(admin.locator('[data-note="limits"]')).toContainText("from 1 to 500");
    for (const [key, value] of [
      ["perMember", "3"],
      ["workspaceMax", "20"],
      ["deleteAfterHours", "14"],
    ])
      await admin.locator(`#issue-vm-${key}`).fill(value);
    await admin.getByRole("button", { name: "Save limits", exact: true }).click();
    await expect(admin.locator("#content")).toContainText("Limits saved.");
    expect(issueVmLimits).toEqual({ perMember: 3, workspaceMax: 20, deleteAfterHours: 14 });
    await admin.locator("#issue-vm-grant-add > summary").click();
    await admin.locator("#issue-vm-grant-limit").fill("5");
    await admin
      .locator("#issue-vm-grant-ends")
      .fill(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));
    await admin.getByRole("button", { name: "Add grant", exact: true }).click();
    await expect(admin.locator("#content")).toContainText("Grant added.");
    await admin.locator(`#vm-host-edit-${vmRunner} > summary`).click();
    await admin.locator(`#vm-host-${vmRunner}-vmVcpus`).fill("4");
    await admin.getByRole("button", { name: "Save VM size", exact: true }).click();
    await expect(admin.locator(`[data-slots="${vmRunner}"]`)).toHaveText(
      "3 slots, limited by vCPUs",
    );
    const cloudProviders = admin.locator("#vm-sizes");
    await expect(cloudProviders.locator("[data-vm-size], select")).toHaveCount(0);
    await expect(cloudProviders).not.toContainText("This size applies");
    const boat = cloudProviders.getByRole("switch", { name: "Make new VMs on boat" });
    await boat.uncheck();
    await expect(cloudProviders).toContainText("boat is off for new VMs.");
    expect(offProviders).toEqual(["boat"]);
    await boat.check();
    await expect(cloudProviders).toContainText("boat is on for new VMs.");
    expect(offProviders).toEqual([]);
    await admin.screenshot({ path: join(out, `issue-vms-${width}.png`), fullPage: true });
    await visit(admin, width, "member-vm", "/dashboard/workspace/member-vm", "Issue VMs");
    await expect(admin).toHaveURL(/\/dashboard\/workspace\/issue-vms#vm-sizes$/);
    await expect(admin.locator("#vm-sizes")).toBeInViewport();
    await admin.screenshot({ path: join(out, `vm-sizes-${width}.png`) });
    await admin.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(admin.locator("#content")).toContainText("Grant revoked.");
    await expect(admin.getByRole("button", { name: "Revoke", exact: true })).toHaveCount(0);
    await admin.unroute("**/api/runners", vmRunners);
    let splits = { enabled: true, maxSubIssues: 2, approvalsBeforeAuto: 2 };
    const splitRoute = async (route: Route) => {
      const body = route.request().method() === "PUT" ? route.request().postDataJSON() : null;
      if (body && body.maxSubIssues > 5) {
        const error = "splits.maxSubIssues must be a whole number from 1 to 5";
        await route.fulfill({ status: 400, json: { error } });
        return;
      }
      if (body) splits = body;
      await route.fulfill({ json: { ...splits, approvedSplits: 1 } });
    };
    await admin.route("**/api/settings/splits", splitRoute);
    let planning = { enabled: false };
    const planningRoute = async (route: Route) => {
      if (route.request().method() === "PUT") planning = route.request().postDataJSON();
      await route.fulfill({ json: planning });
    };
    await admin.route("**/api/settings/planning", planningRoute);
    await visit(admin, width, "splits", "/dashboard/workspace/splits", "Issue splits");
    await expect(admin.locator("#split-progress")).toHaveText(
      "1 approved split so far; splits are automatic after 2.",
    );
    await admin.locator("#split-max-sub-issues").fill("9");
    await admin.getByRole("button", { name: "Save split settings", exact: true }).click();
    await expect(admin.getByRole("alert")).toHaveText(
      "splits.maxSubIssues must be a whole number from 1 to 5",
    );
    await admin.locator("#split-settings").getByRole("switch").uncheck();
    await admin.locator("#split-max-sub-issues").fill("4");
    await admin.locator("#split-approvals").fill("5");
    await admin.getByRole("button", { name: "Save split settings", exact: true }).click();
    await expect(admin.locator("#split-settings")).toContainText("Saved");
    expect(splits).toEqual({ enabled: false, maxSubIssues: 4, approvalsBeforeAuto: 5 });
    await expect(admin.locator("#split-progress")).toContainText("automatic after 5.");
    await admin.screenshot({ path: join(out, `splits-saved-${width}.png`), fullPage: true });
    let experimental = {
      prLabelTool: false,
      linkedPullRequests: false,
      moveStoredSessions: false,
      mcpServers: false,
      slackAgent: false,
    };
    const experimentalRoute = async (route: Route) => {
      if (route.request().method() === "PUT")
        experimental = { ...experimental, ...route.request().postDataJSON() };
      await route.fulfill({ json: { ...experimental, planningSessions: planning.enabled } });
    };
    await admin.route("**/api/settings/experimental", experimentalRoute);
    await expect(admin.locator("#split-settings ~ *")).toHaveCount(0);
    await visit(admin, width, "experimental", "/dashboard/workspace/experimental", "Experimental");
    const switches = admin.locator("#experimental-settings").getByRole("switch");
    await expect(switches).toHaveCount(8);
    await expect(switches.and(admin.locator(":checked"))).toHaveCount(0);
    for (const [name, done] of [
      ["Planning sessions", "Planning sessions setting saved."],
      ["Pull request label tool", "Pull request label tool setting saved."],
      ["Standalone VMs", "Standalone VMs setting saved."],
    ]) {
      await admin.getByRole("switch", { name, exact: true }).check();
      await expect(admin.locator("#experimental-settings")).toContainText(done);
      await expect(admin.getByRole("switch", { name, exact: true })).toBeChecked();
    }
    expect(planning).toEqual({ enabled: true });
    expect(experimental).toMatchObject({ prLabelTool: true, linkedPullRequests: false });
    expect(issueVmLimits).toMatchObject({ exeDevStandalone: true });
    await admin.screenshot({ path: join(out, `experimental-saved-${width}.png`), fullPage: true });
    const workspaceMenu = admin.getByRole("list", { name: "Workspace pages" });
    await expect(workspaceMenu.getByRole("link", { name: "MCP servers" })).toHaveCount(0);
    await admin.getByRole("switch", { name: "MCP servers", exact: true }).check();
    await expect(admin.locator("#experimental-settings")).toContainText(
      "MCP servers setting saved.",
    );
    if (width > 390)
      await expect(workspaceMenu.getByRole("link", { name: "MCP servers" })).toHaveCount(1);
    await admin.getByRole("switch", { name: "Slack agent and connections", exact: true }).check();
    await expect(admin.locator("#experimental-settings")).toContainText(
      "Slack agent and connections setting saved.",
    );
    expect(experimental).toMatchObject({ slackAgent: true, mcpServers: true });
    await admin.getByRole("switch", { name: "Slack agent and connections", exact: true }).uncheck();
    await expect(admin.locator("#experimental-settings")).toContainText(
      "Slack agent and connections setting saved.",
    );
    expect(experimental).toMatchObject({ slackAgent: false, mcpServers: true });
    const tool = (name: string, hint: object) => ({ name, description: "", ...hint });
    const mcpServer = {
      ...{ id: "sentry", name: "Sentry", url: "https://mcp.sentry.dev/mcp", enabled: true },
      ...{ headerNames: ["Authorization"], headers: { Authorization: "set" }, skipped: [] },
      ...{ allowedTools: ["find_issues"], readOnlyTools: [], slackChannel: false },
      catalog: {
        fetchedAt: Date.now() - 3_600_000,
        tools: [
          tool("find_issues", { readOnlyHint: true }),
          tool("update_issue", { destructiveHint: true }),
          tool("get_trace", {}),
        ],
      },
    };
    let mcpBody: Record<string, unknown> = {};
    await admin.route("**/api/settings/mcp-servers**", async (route) => {
      const list = route.request().method() === "GET";
      if (route.request().method() === "PUT") mcpBody = route.request().postDataJSON();
      const server = { ...mcpServer, ...mcpBody, headers: mcpServer.headers };
      await route.fulfill({ json: list ? { servers: [server] } : server });
    });
    await visit(admin, width, "mcp-servers", "/dashboard/workspace/mcp-servers", "MCP servers");
    await expect(admin.locator('[data-mcp-server="sentry"]')).toContainText("1 tool allowed");
    await admin.screenshot({ path: join(out, `mcp-servers-${width}.png`), fullPage: true });
    await admin.locator('[data-mcp="edit:sentry"]').click();
    await expect(admin.locator("[data-mcp-header-status]")).toHaveText("Set");
    await expect(admin.locator("#mcp-tool-1")).toBeDisabled();
    await expect(admin.locator("#mcp-tool-2")).toBeDisabled();
    await admin.locator("#mcp-confirm-2").check();
    await admin.locator("#mcp-tool-2").check();
    await admin.screenshot({ path: join(out, `mcp-servers-edit-${width}.png`), fullPage: true });
    await admin.getByRole("button", { name: "Save", exact: true }).click();
    await expect(admin.locator("#mcp-server-settings")).toContainText("Saved Sentry.");
    expect(mcpBody).toMatchObject({
      allowedTools: ["find_issues", "get_trace"],
      readOnlyTools: ["get_trace"],
      headers: {},
    });
    experimental = { ...experimental, mcpServers: false };
    offProviders = ["exe-dev"];
    await visit(
      admin,
      width,
      "experimental-no-exe",
      "/dashboard/workspace/experimental",
      "Experimental",
    );
    await expect(admin.getByRole("switch", { name: "Runner image", exact: true })).toBeVisible();
    await expect(admin.getByRole("switch", { name: "Standalone VMs", exact: true })).toHaveCount(0);
    offProviders = [];
    const splitMember = await open(width);
    await splitMember.route("**/api/settings/splits", splitRoute);
    await splitMember.route("**/api/settings/experimental", experimentalRoute);
    await visit(splitMember, width, "splits-member", "/dashboard/workspace/splits", "Issue splits");
    await expect(splitMember.locator("#split-settings input:disabled")).toHaveCount(3);
    await expect(splitMember.getByRole("button", { name: "Save split settings" })).toHaveCount(0);
    await expect(splitMember.locator("#split-settings")).toContainText(
      "Only workspace admins can change splits.",
    );
    await visit(
      splitMember,
      width,
      "experimental-member",
      "/dashboard/workspace/experimental",
      "Experimental",
    );
    const memberSwitches = splitMember.locator("#experimental-settings").getByRole("switch");
    await expect(memberSwitches).toHaveCount(6);
    await expect(memberSwitches.and(splitMember.locator(":disabled"))).toHaveCount(6);
    await expect(splitMember.locator("#experimental-settings")).toContainText(
      "Only a workspace admin can change this.",
    );
    await visit(
      splitMember,
      width,
      "mcp-servers-member",
      "/dashboard/workspace/mcp-servers",
      "Your account",
    );
    await expect(splitMember.locator("#mcp-server-settings")).toHaveCount(0);
    await splitMember.context().close();
    const fact = (name: string, text: string, level = "ok") => ({ name, text, level });
    const checked = (state: string, message: string, facts: unknown[]) => ({
      ...{ state, message, facts, checkedAt: Date.now() - 600_000, lastWorkingAt: null },
    });
    let providers: Record<string, unknown> = {
      "exe-dev": {
        set: true,
        off: false,
        vms: [{ vmName: "paws-vm-1", runnerId: null, step: "ready" }],
        check: checked("working", "exe.dev accepted the token.", [
          fact("key", "exe.dev accepted the token"),
          fact("vms", "2 VMs, 0 not running"),
        ]),
      },
      boat: {
        set: true,
        off: false,
        vms: [],
        check: checked("rejected", "boat answered 401: the key was revoked.", [
          fact("key", "boat answered 401", "error"),
        ]),
      },
      instabox: { set: false, off: false, vms: [], check: null },
      tailscale: {
        set: true,
        check: checked("working", "runner-1 joined.", [fact("join", "runner-1 joined at 09:12")]),
      },
      nextCheckAt: Date.now() + 3_600_000,
    };
    const instabox = checked(
      "limited",
      "InstaBox accepted the key, but its plan allows only one size.",
      [
        fact("key", "InstaBox accepted the key"),
        fact("sizes", "Only 2 vCPU / 4096 MiB", "warn"),
        fact("vms", "0 machines, 0 not running"),
      ],
    );
    await admin.route("**/api/settings/vm-providers**", async (route) => {
      const body = route.request().postDataJSON();
      if (route.request().url().endsWith("/check"))
        providers = {
          ...providers,
          [body.key]: {
            ...(providers[body.key] as object),
            check: checked("working", "boat accepted the key.", [
              fact("key", "boat accepted the key"),
            ]),
          },
        };
      else if (route.request().method() === "PUT")
        providers = {
          ...providers,
          [body.provider]: { ...(providers[body.provider] as object), off: body.off },
        };
      await route.fulfill({ json: providers });
    });
    await admin.route("**/api/settings/runner-vm-keys*", async (route) => {
      providers = { ...providers, instabox: { set: true, off: false, vms: [], check: instabox } };
      await route.fulfill({ json: { check: instabox } });
    });
    await admin.setViewportSize({ width: width === 1440 ? 1280 : width, height: 900 });
    await visit(admin, width, "runner-vms", "/dashboard/workspace/runner-vms", "Runner VMs");
    await expect(admin.locator("[data-provider-state]")).toHaveText([
      "✓Working",
      "✕Key rejected",
      "✓Working",
    ]);
    await expect(admin.locator('[data-vm-provider="boat"] [role="alert"]')).toHaveText(
      "boat answered 401: the key was revoked.",
    );
    await admin.screenshot({ path: join(out, `runner-vms-light-${width}.png`), fullPage: true });
    await admin.emulateMedia({ colorScheme: "dark" });
    await admin.reload();
    await expect(admin.locator("[data-provider-state]")).toHaveCount(3);
    await admin.screenshot({ path: join(out, `runner-vms-dark-${width}.png`), fullPage: true });
    await admin.emulateMedia({ colorScheme: "light" });
    await admin.locator('[data-check="boat"]').click();
    await expect(admin.locator('[data-vm-provider="boat"] [data-provider-state]')).toHaveText(
      "✓Working",
    );
    await admin.locator('[data-provider-on="exe-dev"]').click();
    await expect(admin.locator('[data-vm-provider="exe-dev"] [data-provider-state]')).toHaveText(
      "○Off",
    );
    await admin.locator('[data-connect-open="instabox"]').click();
    await admin.locator("#runner-vm-instabox").fill("ibx-synthetic");
    await admin.locator('[data-runner-vm-key="instabox"] button[type="submit"]').click();
    await expect(admin.locator("[data-connect-result]")).toContainText("only one size");
    await admin.screenshot({ path: join(out, `runner-vms-connect-${width}.png`), fullPage: true });
    const scroll = await admin.evaluate(() => document.documentElement.scrollWidth);
    if (scroll > admin.viewportSize()!.width)
      throw new Error(`Runner VMs scrolls sideways (${scroll}px)`);
    await admin.setViewportSize({ width, height: 900 });

    let merging = { ...mergingFixture };
    await admin.route("**/api/settings/merging", async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        if (body.ignoredComments?.[0]?.ignoreCommentMarkers.some((m: string) => m.length > 200))
          return route.fulfill({
            status: 400,
            json: {
              error: "ignoredComments.0.ignoreCommentMarkers.1 must be at most 200 characters",
              field: "ignoredComments.0.ignoreCommentMarkers",
            },
          });
        merging = { ...merging, ...body };
      }
      await route.fulfill({ json: merging });
    });
    await visit(admin, width, "settings-merging", "/dashboard/workspace/merging", "Merging");
    if (width === 1440) {
      await expect(admin.locator("#default-order")).toBeInViewport();
      await expect(admin.locator("#merge-risk-gate")).toBeInViewport();
    }
    await admin.screenshot({ path: join(out, `settings-merging-top-${width}.png`) });
    await expect(admin.locator("#repo-packages-0")).toHaveValue("apps/*");
    await admin.locator("#merge-repositories-projects-group > summary").click();
    await admin.locator("#repo-apps-0").fill("updated-review");
    await admin.locator("#project-lane-0").selectOption("project");
    await admin.locator("#merge-session-group > summary").click();
    await admin.locator('[name="session-done"][value="settled"]').check();
    const quiet = admin.locator('[name="session-quiet"]');
    await expect(quiet).toHaveValue("10");
    for (const value of ["0", "121", "1.5", ""]) {
      await quiet.fill(value);
      expect(await quiet.evaluate((input: HTMLInputElement) => input.checkValidity())).toBe(false);
    }
    await quiet.fill("17");
    const savedSession = admin.waitForRequest(
      (request) => request.method() === "PUT" && request.url().endsWith("/api/settings/merging"),
    );
    await admin.locator("#merge-save").click();
    expect((await savedSession).postDataJSON()).toMatchObject({
      sessionDone: "settled",
      sessionQuietMinutes: 17,
      repositories: {
        "acme/platform": { reviewApps: ["updated-review"], suggestedFindings: false },
      },
      projects: { "project-one": { lane: "project" } },
    });
    await expect(admin.getByText("Merging settings saved.", { exact: false })).toBeVisible();
    await admin.reload();
    await expect(admin.locator('[name="session-done"][value="settled"]')).toBeChecked();
    await expect(admin.locator('[name="session-quiet"]')).toHaveValue("17");
    await admin.locator("#merge-session-group > summary").click();
    await admin.locator("#merge-session").scrollIntoViewIfNeeded();
    await admin.screenshot({
      path: join(out, `settings-merging-settled-${width}.png`),
      fullPage: true,
    });
    await admin.goto(`${f.origin}/dashboard/workspace/merging?q=Ignored%20PR%20comments`);
    await expect(admin.locator("#ignore-markers-0")).toBeVisible();
    await admin
      .locator("#ignore-markers-0")
      .fill(`<!-- deploy-security-proof -->\n${"x".repeat(201)}`);
    await admin.locator("#merge-save").click();
    await expect(admin.locator("#ignore-markers-0-error")).toHaveText(
      "Line 2 must be at most 200 characters",
    );
    await expect(admin.locator("#ignore-markers-0")).toHaveAttribute("aria-invalid", "true");
    await admin.locator("#merge-ignored-comments").scrollIntoViewIfNeeded();
    await admin.screenshot({ path: join(out, `settings-merging-rejected-marker-${width}.png`) });

    let storage: {
      kind: string;
      source: string;
      bucket: string | null;
      endpoint: string | null;
      region: string | null;
      accessKeyId: string | null;
      hasSecretAccessKey: boolean;
      hasSessionToken: boolean;
      closeoutLogRetentionDays: number;
    } = {
      kind: "local",
      source: "settings",
      bucket: null,
      endpoint: null,
      region: null,
      accessKeyId: null,
      hasSecretAccessKey: false,
      hasSessionToken: false,
      closeoutLogRetentionDays: 0,
    };
    await admin.route("**/api/settings/storage", async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        expect(body.secretAccessKey).toBeUndefined();
        expect(body.sessionToken).toBeUndefined();
        storage = { ...storage, ...body };
        await route.fulfill({ json: { ...storage, restartRequired: true } });
      } else await route.fulfill({ json: storage });
    });
    await admin.route("**/api/settings/storage/check", (route) =>
      route.fulfill({ json: { ok: true } }),
    );
    await visit(admin, width, "storage-local", "/dashboard/workspace/storage", "Storage");
    await expect(admin.locator("#storage-kind")).toHaveValue("local");
    await expect(admin.locator("#storage-summary")).toHaveText("Local · Keep forever");
    await expect(admin.locator("#storage-days")).toBeHidden();
    await admin.locator("#storage-edit > summary").click();
    await admin.locator("#storage-days").fill("14");
    await admin.getByRole("button", { name: "Save storage settings" }).click();
    await expect(admin.getByText("Storage settings saved.", { exact: true })).toBeVisible();
    await expect(admin.locator("#storage-summary")).toHaveText("Local · 14 days");
    await expect(admin.getByText("Restart Paws to apply the storage settings.")).toBeVisible();
    await admin.reload();
    await expect(admin.locator("#storage-days")).toHaveValue("14");
    storage = {
      ...storage,
      kind: "s3",
      bucket: "paws-evidence",
      endpoint: "https://s3.example.test",
      region: "us-east-1",
      accessKeyId: "example-key",
      hasSecretAccessKey: true,
      hasSessionToken: true,
    } as typeof storage;
    await admin.reload();
    await expect(admin.locator("#storage-bucket")).toHaveValue("paws-evidence");
    await expect(admin.locator("#storage-secretAccessKey")).toHaveValue("");
    await expect(admin.locator("#storage-sessionToken")).toHaveAttribute(
      "placeholder",
      "Saved, enter a new one to replace it",
    );
    await expect(admin.locator("#storage-summary")).toHaveText("S3 · paws-evidence · 14 days");
    await admin.locator("#storage-edit > summary").click();
    await admin.getByRole("button", { name: "Check connection" }).click();
    await expect(admin.getByText("Connection OK.", { exact: true })).toBeVisible();
    await admin.getByRole("button", { name: "Save storage settings" }).click();
    await expect(admin.getByText("Storage settings saved.", { exact: true })).toBeVisible();
    await admin.screenshot({ path: join(out, `storage-s3-${width}.png`), fullPage: true });
    Object.assign(storage, {
      source: "environment",
      sources: { bucket: { source: "environment", variable: "PAWS_S3_BUCKET" } },
    });
    await admin.reload();
    await admin.locator("#storage-edit > summary").click();
    await expect(admin.getByText("Set by PAWS_S3_BUCKET in the service environment")).toBeVisible();
    await expect(admin.locator("#storage-bucket")).toHaveAttribute("readonly", "");
    await expect(admin.locator("#storage-kind")).toBeDisabled();
    await expect(admin.locator("#storage-region")).toBeEditable();
    await expect(admin.locator("#storage-days")).toBeEnabled();
    await admin.screenshot({ path: join(out, `storage-environment-${width}.png`), fullPage: true });
    const GB = 1024 ** 3;
    const disk = (mount: string, total: number, free: number) => ({
      mount,
      type: mount === "/tmp" ? "tmpfs" : "ext4",
      totalBytes: total * GB,
      freeBytes: free * GB,
      ...(mount === "/tmp" ? { memory: true } : {}),
    });
    const scanned = (machine: string, categories: Record<string, number>) => ({
      id: `snap-${machine}`,
      machine,
      takenAt: Date.now() - 3_600_000,
      partial: false,
      filesystems: { home: disk("/", 200, 61), tmp: disk("/tmp", 16, 9) },
      categories: Object.fromEntries(
        Object.entries(categories).map(([key, gb]) => [key, { bytes: gb * GB, files: 10 }]),
      ),
    });
    const cleanups = [
      {
        id: "cleanup-1",
        machine: "server",
        actor: "schedule",
        startedAt: Date.now() - 86_400_000,
        finishedAt: Date.now() - 86_399_000,
        categories: ["temporary"],
        deleted: [
          {
            category: "temporary",
            ref: "paws-closeout-01J0000000000000000000000A-x",
            bytes: 2 * GB,
          },
        ],
        skipped: [
          {
            category: "temporary",
            ref: "paws-agent-01J0000000000000000000000B-y",
            reason: "owner is running",
          },
        ],
        freedBytes: 2 * GB,
        error: null,
      },
    ];
    let cleanupRules = {
      schedule: { enabled: true, timeUtc: "03:00", machines: ["server"] },
      categories: {
        temporary: { enabled: true, olderThanHours: 24 },
        closeout_logs: { enabled: true },
      },
    };
    await admin.route("**/api/settings/storage-usage", (route) =>
      route.fulfill({
        json: {
          scanning: false,
          live: { home: disk("/", 500, 180), tmp: disk("/tmp", 8, 1), checkedAt: Date.now() },
          snapshots: [
            scanned("server", {
              transcripts: 12,
              closeout: 9,
              evidence: 4,
              repositories: 60,
              temporary: 6.5,
              secrets: 0.01,
              other: 2,
            }),
            scanned("runner-1", {
              repositories: 40,
              worker_logs: 3,
              executions: 18,
              tool_caches: 22,
              other: 1,
            }),
          ],
          runners: [
            {
              machine: "runner-1",
              name: "build-box",
              state: "fresh",
              online: true,
              reporting: false,
              ageMs: 3_600_000,
              snapshot: scanned("runner-1", {
                repositories: 40,
                worker_logs: 3,
                executions: 18,
                tool_caches: 22,
                other: 1,
              }),
            },
            {
              machine: "runner-2",
              name: "old-box",
              state: "unsupported",
              online: true,
              reporting: false,
              ageMs: null,
              snapshot: null,
            },
          ],
        },
      }),
    );
    await admin.route("**/api/settings/storage-cleanup", async (route) => {
      if (route.request().method() === "PUT") cleanupRules = route.request().postDataJSON();
      await route.fulfill({ json: cleanupRules });
    });
    await admin.route("**/api/settings/storage-cleanup/history", (route) =>
      route.fulfill({ json: cleanups }),
    );
    await admin.route("**/api/settings/storage-cleanup/preview", (route) =>
      route.fulfill({
        json: {
          id: "preview-1",
          expiresAt: Date.now() + 900_000,
          items: [
            {
              category: "temporary",
              ref: "paws-closeout-01J0000000000000000000000C-a",
              bytes: 4 * GB,
            },
            {
              category: "temporary",
              ref: "paws-agent-01J0000000000000000000000D-b",
              bytes: 1.5 * GB,
            },
            { category: "closeout_logs", ref: "closeout_step/p1/s1", bytes: 0.2 * GB },
          ],
          kept: [{ category: "temporary", reason: "owner is running", count: 2 }],
        },
      }),
    );
    let ranWith: unknown = null;
    await admin.route("**/api/settings/storage-cleanup/run", (route) => {
      ranWith = route.request().postDataJSON();
      return route.fulfill({
        json: {
          ...cleanups[0],
          id: "cleanup-2",
          actor: "admin",
          deleted: [],
          skipped: [],
          freedBytes: 5.7 * GB,
        },
      });
    });
    await admin.reload();
    await expect(admin.getByText("Update the runner to see disk use")).toBeVisible();
    await expect(
      admin.getByText("/tmp is more than 80% full on the server (88%)", { exact: false }),
    ).toBeVisible();
    await expect(admin.getByText("/tmp (memory)").first()).toBeVisible();
    await admin.getByRole("heading", { name: "Disk use" }).scrollIntoViewIfNeeded();
    await expect(admin.locator("#cleanup-summary")).toHaveText(
      "Daily at 03:00 UTC on Paws server · Deletes temporary files older than 24 hours and Closeout logs past retention",
    );
    await expect(admin.locator("#cleanup-form")).toBeHidden();
    await admin.screenshot({ path: join(out, `storage-disk-${width}.png`), fullPage: true });
    await admin.locator("#cleanup-rules > summary").click();
    await admin.locator("#cleanup-hours").fill("48");
    await admin.getByRole("button", { name: "Save rules" }).click();
    await expect(admin.getByText("Cleanup rules saved.")).toBeVisible();
    expect(cleanupRules.categories.temporary.olderThanHours).toBe(48);
    await admin
      .locator("#cleanup-form")
      .screenshot({ path: join(out, `storage-rules-${width}.png`) });
    await admin.getByRole("button", { name: "Preview cleanup" }).click();
    await expect(admin.getByRole("dialog")).toContainText("Clean up the Paws server");
    await admin.screenshot({ path: join(out, `storage-preview-${width}.png`) });
    await admin.getByRole("button", { name: "Delete 3 items" }).click();
    await expect(admin.getByRole("dialog")).toHaveCount(0);
    expect(ranWith).toEqual({ previewId: "preview-1" });
    await admin.locator("#cleanup-history > summary").click();
    await admin.getByRole("button", { name: "Show items" }).first().click();
    await expect(admin.getByText("owner is running").first()).toBeVisible();
    await admin.locator("#cleanup-history").scrollIntoViewIfNeeded();
    await admin.screenshot({ path: join(out, `storage-history-${width}.png`) });
    for (const path of [
      "storage-usage",
      "storage-cleanup",
      "storage-cleanup/history",
      "storage-cleanup/preview",
      "storage-cleanup/run",
    ])
      await admin.unroute(`**/api/settings/${path}`);
    await admin.unroute("**/api/settings/storage");
    await admin.unroute("**/api/settings/storage/check");
    const telemetrySignal = (enabled: boolean, rest: Record<string, unknown>) => ({
      enabled,
      ...rest,
    });
    let telemetry: Record<string, unknown> = {
      enabled: false,
      endpoint: "",
      protocol: "http/protobuf",
      headerName: "Authorization",
      environment: "",
      metrics: telemetrySignal(true, {
        intervalMinutes: 1,
        temporality: "delta",
        durations: "histogram",
      }),
      alerts: telemetrySignal(true, { minSeverity: "warning", sendCleared: true }),
      items: telemetrySignal(true, { scope: "all", includeRepositoryAndRunner: true }),
      traces: telemetrySignal(false, { which: "all", detail: "stages_and_checks", slowHours: 4 }),
      headerValue: "set",
      status: {
        error: null,
        metrics: { lastExportAt: Date.now() - 12_000, failuresLastHour: 0 },
        logs: { lastExportAt: null, failuresLastHour: 0 },
        traces: { lastExportAt: null, failuresLastHour: 0 },
      },
    };
    await admin.route("**/api/settings/telemetry", async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        expect(body.headerValue).toBeUndefined();
        telemetry = { ...telemetry, ...body };
      }
      await route.fulfill({ json: telemetry });
    });
    await admin.route("**/api/settings/telemetry/check", (route) =>
      route.fulfill({ json: { ok: false, status: 401, error: "Unauthorized" } }),
    );
    await visit(admin, width, "telemetry-off", "/dashboard/workspace/telemetry", "Telemetry");
    await expect(admin.locator("[data-telemetry-status]")).toHaveText("Off");
    await expect(admin.locator("#telemetry-destination")).toHaveCount(0);
    await admin.getByRole("button", { name: "Configure destination" }).click();
    await expect(admin.locator("#telemetry-headerValue")).toHaveAttribute(
      "placeholder",
      "Stored as a secret",
    );
    await admin.getByRole("switch", { name: "Traces" }).click();
    await admin.locator("#telemetry-endpoint").fill("https://otel.example.test");
    await admin.getByText("Protocol and environment").click();
    await admin.getByLabel("gRPC").check();
    await admin.getByRole("button", { name: "Send test" }).click();
    await expect(admin.getByRole("alert")).toHaveText("Test export failed (401): Unauthorized");
    await expect(admin.locator("[data-telemetry-status]")).toHaveText("Off");
    await admin.screenshot({ path: join(out, `telemetry-configure-${width}.png`), fullPage: true });
    await admin.getByRole("switch", { name: "Export to OpenTelemetry" }).click();
    await admin.getByRole("button", { name: "Save", exact: true }).click();
    await expect(admin.getByText("Telemetry settings saved.", { exact: true })).toBeVisible();
    await expect(admin.locator("[data-telemetry-status]")).toContainText("Exporting · last export");
    await expect(admin.locator("#telemetry-traces-slowHours")).toBeVisible();
    expect(telemetry).toMatchObject({ enabled: true, protocol: "grpc", traces: { enabled: true } });
    await admin.screenshot({ path: join(out, `telemetry-on-${width}.png`), fullPage: true });
    const telemetryMember = await open(width);
    await visit(
      telemetryMember,
      width,
      "telemetry-member",
      "/dashboard/workspace/telemetry",
      "Your account",
    );
    await expect(telemetryMember.locator("#telemetry-settings")).toHaveCount(0);
    await telemetryMember.close();

    const auditEntry = (id: number, actorName: string | null, action: string, subject: string) => ({
      ...{ id, actorId: actorName ? `user-${id}` : null, actorName, action, subject },
      createdAt: Date.now() - id * 3_600_000,
    });
    await admin.route("**/api/workspaces/audit*", (route) =>
      route.fulfill({
        json: new URL(route.request().url()).searchParams.has("before")
          ? {
              entries: [auditEntry(6, null, "access.denied", "/api/settings/merge")],
              nextBefore: null,
            }
          : {
              entries: [
                auditEntry(1, "Admin", "workspace.member.role_changed", "Person"),
                auditEntry(2, "Admin", "repositories.updated", "workspace"),
                auditEntry(3, null, "github.webhook_secret.rotated", "github-integration"),
                auditEntry(4, "Pascal Matthiesen", "linear.action", "linear:session:activity"),
                auditEntry(5, "Admin", "github.connect.started", "workspace"),
              ],
              nextBefore: 5,
            },
      }),
    );
    await visit(admin, width, "settings-audit", "/dashboard/workspace/audit", "Audit history");
    const auditRows = admin.locator("[data-audit-table] tbody tr");
    await expect(auditRows).toHaveCount(5);
    await expect(auditRows.first().locator("td").first()).toHaveText(
      "workspace member role changed",
    );
    await expect(auditRows.nth(2).locator("td").nth(1)).toHaveText("Paws");
    const auditWords = await admin.locator("[data-audit-table] td").evaluateAll((cells) =>
      cells
        .filter((cell) => ["Admin", "Person", "workspace"].includes(cell.textContent ?? ""))
        .map((cell) => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          return range.getClientRects().length;
        }),
    );
    expect(auditWords.length).toBeGreaterThan(4);
    expect(auditWords.every((lines) => lines === 1)).toBe(true);
    expect(await admin.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await admin.screenshot({ path: join(out, `settings-audit-${width}.png`), fullPage: true });
    await admin.getByRole("button", { name: "Load older changes" }).click();
    await expect(auditRows).toHaveCount(6);
    await expect(admin.getByRole("button", { name: "Load older changes" })).toBeHidden();
    await admin.unroute("**/api/workspaces/audit*");

    const metricCalls: string[] = [];
    const sample = (at: number, p95: number, gauge: number | null = null) => ({
      ...{ at, count: 60, sum: p95 * 30, max: p95 * 2, gauge, p50: p95 / 2, p95, p99: p95 },
      atMostMs: null,
    });
    const hours = Array.from({ length: 24 }, (_, hour) => Date.now() - (23 - hour) * 3_600_000);
    const metric = (
      name: string,
      labels: Record<string, string>,
      value: (i: number) => number,
    ) => ({ name, labels, points: hours.map((at, i) => sample(at, value(i), value(i))) });
    await admin.route("**/api/metrics?**", (route) => {
      metricCalls.push(route.request().url());
      const empty = new URL(route.request().url()).searchParams.get("step") === "minute";
      route.fulfill({
        json: {
          step: "hour",
          from: hours[0],
          to: Date.now(),
          series: empty
            ? []
            : [
                metric("process.event_loop_lag", {}, (i) => (i === 14 ? 240 : 30 + i)),
                metric("process.cpu_percent", {}, (i) => 20 + (i % 5) * 4),
                metric("process.rss_bytes", {}, (i) => (300 + i * 4) * 1024 ** 2),
                metric("host.operation", { operation: "closeout.report" }, () => 420),
                metric("http.request", { route: "/api/issues", status_class: "2xx" }, () => 180),
                metric("http.request", { route: "/api/overview", status_class: "2xx" }, () => 620),
                metric("linear.call", { caller: "poll", status_class: "2xx" }, () => 340),
                metric("github.call", { caller: "pulls", status_class: "5xx" }, () => 2_400),
                metric("linear.rate_remaining", {}, () => 4_820),
                metric("github.rate_remaining", {}, () => 4_100),
                metric("job.depth", { queue: "merge" }, () => 3),
                metric("job.oldest_age_ms", { queue: "merge" }, () => 42_000),
                metric("job.wait", { queue: "merge" }, () => 1_800),
                metric("outbox.wait", { kind: "linear.comment" }, () => 120),
              ],
        },
      });
    });
    await admin.route("**/api/metrics/stages?**", (route) => {
      const from = Number(new URL(route.request().url()).searchParams.get("from"));
      const empty = from > Date.now() - 2 * 3_600_000;
      const stages = (scale: number) => ({
        ...{
          queued: 4 * 60_000 * scale,
          running: 22 * 60_000 * scale,
          verifying: 9 * 60_000 * scale,
        },
        ...{ awaitingInput: 6 * 60_000 * scale, mergeQueue: 11 * 60_000 * scale },
      });
      route.fulfill({
        json: {
          items: empty
            ? []
            : [1, 2, 3].map((scale) => ({
                ...{
                  itemId: `item-${scale}`,
                  identifier: `PAS-${100 + scale}`,
                  title: `Item ${scale}`,
                },
                ...{ state: "merged", stagesMs: stages(scale) },
              })),
          checks: empty
            ? []
            : [
                { checkId: "test", runs: 12, timeouts: 1, medianMs: 540_000, p95Ms: 1_320_000 },
                { checkId: "lint", runs: 12, timeouts: 0, medianMs: 48_000, p95Ms: 61_000 },
              ],
        },
      });
    });
    await visit(
      admin,
      width,
      "settings-performance",
      "/dashboard/workspace/performance",
      "Performance",
    );
    for (const name of ["work", "responsiveness", "queues", "services"])
      await expect(admin.locator(`[data-perf-section="${name}"]`)).toBeVisible();
    await expect(admin.locator("[data-perf-tile]")).toHaveCount(4);
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const before = metricCalls.length;
    await admin.getByRole("button", { name: "1 h", exact: true }).click();
    await expect(admin.getByText("No data in this range")).toBeVisible();
    expect(metricCalls.length).toBe(before + 1);
    await admin.screenshot({ path: join(out, `settings-performance-empty-${width}.png`) });
    await admin.unroute("**/api/metrics?**");
    await admin.unroute("**/api/metrics/stages?**");
    await admin.route("**/api/metrics?**", (route) =>
      route.fulfill({ json: { step: "hour", from: hours[0], to: Date.now(), series: [] } }),
    );
    await admin.route("**/api/metrics/stages?**", (route) =>
      route.fulfill({
        json: {
          items: [1, 2, 3, 4].map((scale) => ({
            ...{
              itemId: `item-${scale}`,
              identifier: `PAS-${200 + scale}`,
              title: `Item ${scale}`,
            },
            state: "running",
            stagesMs: {
              ...{ queued: 3 * 60_000 * scale, running: 25 * 60_000 * scale, verifying: 0 },
              ...{ awaitingInput: 0, mergeQueue: 0 },
            },
          })),
          checks: [],
        },
      }),
    );
    await visit(
      admin,
      width,
      "settings-performance-partial",
      "/dashboard/workspace/performance",
      "Performance",
    );
    await expect(admin.locator("[data-perf-section]")).toHaveCount(1);
    await expect(admin.locator("[data-perf-tile]")).toHaveCount(0);
    await expect(admin.locator("[data-perf-unavailable]")).toHaveCount(1);
    await expect(admin.locator('[data-perf-section="work"] a').first()).toBeInViewport();
    await admin.screenshot({ path: join(out, `settings-performance-partial-view-${width}.png`) });
    await admin.unroute("**/api/metrics?**");
    await admin.unroute("**/api/metrics/stages?**");

    await admin.route("**/api/settings/agents", (route) =>
      route.fulfill({
        json: {
          defaults: {
            implementer: { agent: "claude", model: "opus" },
            reviewer: { agent: "codex", model: "gpt-5.4" },
          },
          presets: {
            Opus: {
              implementer: { agent: "claude", model: "opus", effort: "high" },
              reviewer: { agent: "codex", model: "gpt-5.4", effort: "high" },
            },
            Codex: {
              implementer: { agent: "codex", model: "gpt-5.4", effort: "high" },
              reviewer: { agent: "claude", model: "opus", effort: "high" },
            },
          },
        },
      }),
    );
    await admin.route("**/api/runners/models", (route) =>
      route.fulfill({
        json: {
          catalogs: [
            {
              agent: "claude",
              updatedAt: 1,
              efforts: [{ id: "high", name: "High" }],
              models: [{ id: "opus", name: "Opus", efforts: [{ id: "high", name: "High" }] }],
            },
            {
              agent: "codex",
              updatedAt: 1,
              efforts: [{ id: "high", name: "High" }],
              models: [{ id: "gpt-5.4", name: "GPT 5.4", efforts: [{ id: "high", name: "High" }] }],
            },
          ],
        },
      }),
    );
    await visit(admin, width, "settings-agents", "/dashboard/workspace/agents", "Agents");
    await expect(admin.locator("#preset-0-name")).toHaveValue("Opus");
    await expect(admin.locator("#preset-1-name")).toHaveValue("Codex");
    if (width === 1440) {
      await expect(admin.getByText("Edit implementer", { exact: true })).toBeInViewport();
      await expect(admin.getByRole("button", { name: "Add preset", exact: true })).toBeInViewport();
    }
    await admin.screenshot({ path: join(out, `settings-agents-summary-${width}.png`) });
    const presetEditor = admin.locator("#preset-0-editor > summary");
    await presetEditor.click();
    await expect(admin.locator("#preset-0-reviewer-model")).toBeVisible();
    await expect(admin.locator("#preset-1-name")).toBeHidden();
    await admin.screenshot({ path: join(out, `settings-agents-preset-${width}.png`) });
    await presetEditor.click();
    await expect(admin.locator("#preset-0-reviewer-model")).toBeHidden();
    await expect(admin.locator(".settings-nav")).toHaveCount(0);
    if (width <= 390) await admin.getByRole("button", { name: "Open navigation" }).click();
    const submenu = (width <= 390 ? admin.getByRole("dialog") : admin)
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("list", { name: "Workspace pages" })
      .getByRole("link");
    await expect(submenu).toHaveCount(17);
    await expect(submenu.and(admin.locator('[aria-current="page"]'))).toHaveText("Agents");
    await admin.screenshot({
      path: join(out, `workspace-submenu-${width}.png`),
      animations: "disabled",
    });
    if (width <= 390) {
      await submenu.filter({ hasText: "Merging" }).click();
      await expect(admin.locator("#content h1")).toHaveText("Merging");
      await admin.goBack();
      await expect(admin.locator("#content h1")).toHaveText("Agents");
    }
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expect(admin.getByRole("heading", { name: "Agent commands" })).toHaveCount(0);
    await expect(admin.getByLabel("Grok binary path")).toHaveCount(0);
    await admin.route("**/api/settings/agents", async (route) => {
      const body = route.request().postDataJSON();
      expect(body).not.toHaveProperty("grok");
      expect(body).not.toHaveProperty("opencode");
      await route.fulfill({ json: body });
    });
    await admin.getByRole("button", { name: "Save settings", exact: true }).click();
    await expect(
      admin.getByText("Agent settings saved. New work will use these profiles."),
    ).toBeVisible();
    await admin.screenshot({
      path: join(out, `agent-settings-saved-${width}.png`),
      fullPage: true,
    });
    await admin.unroute("**/api/settings/agents");
    await admin.route("**/api/settings/agents", (route) =>
      route.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad gateway</html>" }),
    );
    await admin.goto(`${f.origin}/dashboard/workspace/agents`);
    await expect(admin.getByText("Couldn't load agent settings.")).toBeVisible();
    await expect(admin.getByText("Bad gateway")).toHaveCount(0);
    await admin.screenshot({ path: join(out, `agent-settings-failed-${width}.png`) });
    const timeLimits = { implementationMinutes: 120, fixesMinutes: 60, closeoutMinutes: 30 };
    let timeLimitPuts = 0;
    await admin.route("**/api/settings/time-limits", (route) => {
      if (route.request().method() === "PUT") timeLimitPuts++;
      return route.fulfill({ json: { configured: true, default: timeLimits } });
    });
    await admin.goto(`${f.origin}/dashboard/workspace/limits`);
    const queueFailure = admin.locator("#queue-settings").getByRole("alert");
    await expect(queueFailure).toContainText("Couldn't load queue settings.");
    await expect(queueFailure).not.toContainText("Bad gateway");
    const retry = queueFailure.getByRole("button", { name: "Retry" });
    const [message, action] = await Promise.all([
      queueFailure.locator("span").boundingBox(),
      retry.boundingBox(),
    ]);
    expect(message!.width + action!.width).toBeLessThan(width);
    expect(
      Math.abs(message!.y + message!.height / 2 - (action!.y + action!.height / 2)),
    ).toBeLessThan(8);
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await admin.getByRole("button", { name: "Save time limits" }).click();
    await expect(admin.locator("#time-limit-settings").getByText("Saved")).toBeVisible();
    expect(timeLimitPuts).toBe(1);
    await admin.screenshot({
      path: join(out, `queue-settings-failed-${width}.png`),
      fullPage: true,
    });
    await admin.unroute("**/api/settings/agents");
    await admin.route("**/api/settings/agents", (route) =>
      route.fulfill({
        json: {
          defaults: {
            implementer: { agent: "claude", model: null },
            reviewer: { agent: "codex", model: null },
          },
          queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
        },
      }),
    );
    await retry.click();
    await expect(admin.locator("#queue-start-timeout")).toHaveValue("24");
    await admin.screenshot({
      path: join(out, `queue-settings-retried-${width}.png`),
      fullPage: true,
    });
    await admin.unroute("**/api/settings/agents");
    await admin.unroute("**/api/settings/time-limits");
    await admin.unroute("**/api/runners/models");
    const at = Date.UTC(2026, 10, 20, 12);
    const latest = "Run bun run check before pushing; Closeout runs only the affected tests.";
    const notebook = {
      ...{ kind: "repository", id: "acme/app", revision: 3, size: 11_890, limit: 12_000 },
      entries: [
        latest,
        "Migrations are append-only. Change the schema in src/db/schema-pg, then generate.",
      ].map((text, index) => ({ id: `e${index}`, body: text, updatedAt: at })),
      changes: [
        { id: "c2", action: "patch", before: "Run bun run check.", after: latest, actor: "Ann" },
        { id: "c1", action: "add", before: null, after: "Run bun run check.", item: "PAS-12" },
      ].map((change, index) => ({
        ...{ entryId: "e0", item: null, actor: null, at: at - index * 3_600_000 },
        ...{ undoable: index === 0, ...change },
      })),
    };
    const member = await open(width);
    await member.route("**/api/notebooks**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/notebooks")
        return route.fulfill({
          json: {
            notebooks: [
              { kind: "user", id: "u1", name: "Your notebook", size: 0, limit: 4_000 },
              { kind: "project", id: "p1", name: "Launch", size: 0, limit: 4_000 },
              { kind: "channel", id: "C1", name: "#launch", size: 310, limit: 4_000 },
              { kind: "repository", id: "acme/app", name: "acme/app", size: 11_890, limit: 12_000 },
            ],
          },
        });
      if (path.endsWith("/edits"))
        return route.fulfill({
          status: 409,
          json: {
            error:
              "the notebook would hold 12040 characters, over its 12000 limit; remove or shorten entries in the same call",
            operation: null,
            notebook,
          },
        });
      return route.fulfill({ json: notebook });
    });
    await follow(member, "/dashboard/workspace/notebook", "/dashboard/notebooks", "Your notebook");
    if (width > 390) await expect(member.getByRole("link", { name: "Notebooks" })).toBeVisible();
    await visit(member, width, "notebook-list", "/dashboard/notebooks", "Notebooks");
    await expect(member.locator("#notebooks-page h2")).toHaveText([
      "Your notebook",
      "Projects",
      "Slack channels",
      "Repositories",
    ]);
    await expect(member.locator("#notebooks-page")).toContainText(
      "Paws writes here when you talk to it in a direct message. Only you can see it.",
    );
    await member.getByRole("button", { name: "acme/app" }).click();
    await expect(member.locator("#content")).toContainText("11,890 of 12,000 characters");
    await member.getByRole("button", { name: "Remove" }).first().click();
    await expect(member.locator("#content")).toContainText("Remove this entry?");
    await member.getByLabel("New entry").fill("Tailscale serves the live preview.");
    await member.getByRole("button", { name: "Add", exact: true }).click();
    await expect(member.getByRole("alert")).toHaveText(
      "This notebook is full. Remove or shorten an entry first.",
    );
    if (width <= 390)
      for (const control of await member.locator("#notebooks-page button, textarea").all())
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await member.screenshot({ path: join(out, `notebook-${width}.png`), fullPage: true });
    await member.unroute("**/api/notebooks**");
    await member.close();
    await page.route("**/api/runners", (route) =>
      route.fulfill({
        json: {
          runners: [
            {
              id: "agent-summary-runner",
              name: "build-box",
              ownerUserId: "member",
              codingAgents: ["claude", "codex", "grok"].map((agent) => ({
                agent,
                current: "1",
              })),
              agents: [{ agent: "claude", status: "signed_out", checkedAt: 1 }],
            },
          ],
        },
      }),
    );
    await page.route("**/api/runners/agent-accounts", (route) =>
      route.fulfill({
        json: {
          accounts: [
            { agent: "claude", credential: {}, extraUsage: false, usage: null },
            { agent: "codex", credential: null, extraUsage: false, usage: null },
            {
              agent: "grok",
              credential: {},
              usage: {
                limits: [{ window: "5h", usedPercent: 100, resetsAt: Date.now() + 3_600_000 }],
              },
            },
          ].map((account) => ({ ...account, id: account.agent, label: account.agent })),
        },
      }),
    );
    for (const [name, path, heading] of [
      ["findings", "/dashboard/findings", "Findings"],
      ["runners", "/dashboard/runners", "Runners"],
    ] as const)
      await visit(page, width, name, path, heading);
    const summary = page.getByRole("link", {
      name: /Claude signed in.*Codex needs sign-in.*Grok quota cooldown until/,
    });
    await summary.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, `runner-agents-${width}.png`), fullPage: true });
    await summary.click();
    await expect(page).toHaveURL(`${f.origin}/dashboard/settings/agent-accounts`);
    await page.unroute("**/api/runners/agent-accounts");
    for (const viewer of [admin, page]) {
      let saved: unknown = { agentRead: true, mirrors: false };
      await viewer.route("**/api/settings/github-access", async (route) => {
        if (route.request().method() === "PUT")
          saved = { ...route.request().postDataJSON(), restartRequired: true };
        await route.fulfill({ json: saved });
      });
    }
    await visit(
      admin,
      width,
      "settings-repositories",
      "/dashboard/workspace/repositories",
      "Repositories",
    );
    await expect(admin.locator('#repositories-settings [role="alert"]')).toHaveCount(0);
    await admin.getByLabel("Use local mirrors").check();
    await admin.getByRole("button", { name: "Save GitHub access" }).click();
    await expect(
      admin.getByText("Restart Paws for Closeout policy reads to use the new mirrors setting."),
    ).toBeVisible();
    await expect(admin.getByText(PAWS_YAML_LINE)).toBeVisible();
    await expect(admin.getByRole("button", { name: "Add description" })).toHaveCount(0);
    await admin.screenshot({
      path: join(out, `settings-repositories-${width}.png`),
      fullPage: true,
    });
    await visit(
      page,
      width,
      "settings-repositories-member",
      "/dashboard/workspace/repositories",
      "Repositories",
    );
    await expect(page.locator("#repositories-settings form")).toHaveCount(0);
    await expect(page.getByText(PAWS_YAML_LINE)).toBeVisible();
    const commit = "3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345";
    await admin.route("**/api/settings/closeout-summary", (route) =>
      route.fulfill({
        json: {
          repositories: [
            {
              repository: "pmdroid/paws-app",
              commit,
              rerun: {
                conflict: { run: ["lint", "typecheck"], reviews: false },
                ci: { run: "failed" },
              },
              checks: [
                { id: "lint", ci: "lint*" },
                { id: "typecheck", ci: "lint*" },
                {
                  id: "test",
                  ci: "test (*",
                  since: ["bun", "scripts/test-since.ts", "{since}"],
                  select: {
                    runner: "bun",
                    always: ["test/boundaries.test.ts"],
                    full_on: ["bun.lock", "package.json"],
                    max_selected: 120,
                  },
                },
              ],
            },
            {
              repository: "pmdroid/docs",
              commit,
              rerun: null,
              checks: [{ id: "lint" }, { id: "test", since: ["bun", "test", "{since}"] }],
            },
            {
              repository: "pmdroid/raspair",
              commit,
              error: "/rerun/ci/run must be equal to one of the allowed values",
            },
          ],
        },
      }),
    );
    const closeoutSeen = await visit(
      admin,
      width,
      "settings-closeout",
      "/dashboard/workspace/closeout",
      "Closeout",
    );
    await expect(admin.locator("[data-closeout-repo], [data-closeout-error]")).toHaveCount(3);
    await expect(admin.locator("[data-reviews-skipped]")).toBeVisible();
    await expect(admin.getByText("Paws applies the policy once it has read it.")).toBeVisible();
    expect(
      closeoutSeen.filter((r) => r.path.startsWith("/api/settings")).map((r) => r.path),
    ).toEqual(["/api/settings/closeout-summary"]);
    await visit(
      page,
      width,
      "settings-closeout-member",
      "/dashboard/workspace/closeout",
      "Your account",
    );
    await expect(page).toHaveURL(`${f.origin}/dashboard/settings/account`);
    for (const [name, path, heading] of [
      ["settings-brief", "/dashboard/workspace/brief", "Agent instructions"],
      ["settings-workspace", "/dashboard/workspace/workspace", "Integrations"],
    ] as const)
      await visit(admin, width, name, path, heading);
    await admin.route("**/api/settings/skills", (route) =>
      route.fulfill({
        json: {
          skills: [],
          agents: ["claude", "codex", "grok"],
          limitBytes: 20000000,
          projectRoots: { projects: { "acme/app": { root: "/srv/app/skills" } } },
        },
      }),
    );
    await admin.reload();
    await visit(
      admin,
      width,
      "repository-skill-roots",
      "/dashboard/settings/brief",
      "Agent instructions",
    );
    await admin.locator("#skill-roots").evaluate((details: HTMLDetailsElement) => {
      details.open = true;
    });
    await expect(admin.locator('[name="root-repo"]')).toHaveValue("acme/app");
    await expect(admin.locator('[name="root-path"]')).toHaveValue("/srv/app/skills");
    const skillRoots = admin.locator("#skill-roots");
    if (await skillRoots.locator(":scope:not([open]) > summary").count())
      await skillRoots.locator(":scope > summary").click();
    await admin.getByRole("button", { name: "Add repository", exact: true }).click();
    await admin.locator('[name="root-repo"]').nth(1).fill("acme/other");
    await admin.locator('[name="root-path"]').nth(1).fill("/srv/other/skills");
    const projectRoots = {
      projects: {
        "acme/app": { root: "/srv/app/skills" },
        "acme/other": { root: "/srv/other/skills" },
      },
    };
    await admin.route("**/api/settings/skills", async (route) => {
      expect(route.request().method()).toBe("PUT");
      expect(route.request().postDataJSON()).toEqual({ projectRoots });
      await route.fulfill({
        status: 400,
        json: { error: "acme/other root is not a directory on the Paws host" },
      });
    });
    await admin.getByRole("button", { name: "Save skill roots", exact: true }).click();
    await expect(
      admin.getByRole("alert").filter({ hasText: "not a directory on the Paws host" }),
    ).toBeVisible();
    await expect(admin.locator('[name="root-path"]').nth(1)).toHaveValue("/srv/other/skills");
    await admin.route("**/api/settings/skills", (route) =>
      route.fulfill({
        json: {
          skills: [],
          agents: ["claude", "codex", "grok"],
          limitBytes: 20000000,
          projectRoots,
          notice: "Saved project skill roots.",
        },
      }),
    );
    await admin.getByRole("button", { name: "Save skill roots", exact: true }).click();
    await expect(admin.getByText("Saved project skill roots.")).toBeVisible();
    await expect(admin.locator('[name="root-repo"]')).toHaveCount(2);
    await admin.screenshot({
      path: join(out, `repository-skill-roots-${width}.png`),
      fullPage: true,
    });
    await admin.unroute("**/api/settings/skills");
    await visit(
      admin,
      width,
      "settings-merging-old-link",
      "/dashboard/settings/merging",
      "Merging",
    );
    await expect(admin).toHaveURL(`${f.origin}/dashboard/workspace/merging`);
    const sidebar = (viewer: Page) =>
      viewer.getByRole("navigation", { name: "Main navigation" }).getByRole("link");
    if (width > 390)
      await expect(sidebar(admin).filter({ hasText: /^(Workspace|Settings)$/ })).toHaveText([
        "Workspace",
        "Settings",
      ]);
    await visit(page, width, "settings-member", "/dashboard/settings/merging", "Your account");
    await expect(page).toHaveURL(`${f.origin}/dashboard/settings/account`);
    await expect(page.locator(".settings-nav")).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Workspace pages" })).toHaveCount(0);
    for (const viewer of [admin, page]) {
      if (viewer === admin) await viewer.goto(`${f.origin}/dashboard/settings`);
      if (width <= 390) await viewer.getByRole("button", { name: "Open navigation" }).click();
      const settingsMenu = (width <= 390 ? viewer.getByRole("dialog") : viewer)
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("list", { name: "Settings pages" })
        .getByRole("link");
      const own = ["Your account", "Agent accounts"];
      await expect(settingsMenu).toHaveText(
        viewer === admin ? own : [...own, "Agents", "Repositories", "Issue splits", "Issue VMs"],
      );
      await expect(settingsMenu.and(viewer.locator('[aria-current="page"]'))).toHaveText(
        "Your account",
      );
      await viewer.screenshot({
        path: join(out, `settings-submenu-${viewer === admin ? "admin" : "member"}-${width}.png`),
        animations: "disabled",
      });
      await settingsMenu.filter({ hasText: "Agent accounts" }).click();
      await expect(viewer.locator("#content h1")).toHaveText("Agent accounts");
      await viewer.goBack();
      await expect(viewer.locator("#content h1")).toHaveText("Your account");
    }
    if (width > 390)
      await expect(sidebar(page).filter({ hasText: /^(Workspace|Settings)$/ })).toHaveText([
        "Settings",
      ]);
    await page.screenshot({
      path: join(out, `settings-merging-member-${width}.png`),
      fullPage: true,
    });
    await visit(page, width, "issue-vms-member", "/dashboard/workspace/issue-vms", "Issue VMs");
    await expect(page.locator("#issue-vm-settings tbody tr")).toHaveCount(1);
    await expect(page.locator("#issue-vm-settings :is(input, select, button)")).toHaveCount(0);
    await admin.route("**/api/workspaces/github-connect", (route) =>
      route.fulfill({
        json: {
          status: "connected",
          canManage: true,
          requiresSignIn: false,
          repositoryCount: 1,
          lastDelivery: { event: "check_suite", receivedAt: Date.now() },
        },
      }),
    );
    await admin.route("**/api/workspaces/github-setup*", (route) =>
      route.fulfill({
        json: {
          signedIn: true,
          cached: true,
          installationId: "1",
          repositories: [
            { repository: "acme/app", private: true },
            { repository: "acme/site", private: false },
          ],
          teams: [{ id: "team", name: "Team", key: "TEAM" }],
          mappings: [{ repository: "acme/app", teamId: "team" }],
          refreshedAt: Date.now() - 120_000,
        },
      }),
    );
    await admin.route("**/api/workspaces/slack", (route) =>
      route.fulfill({
        json: {
          configured: true,
          redirectUrl: "https://paws.example/oauth/slack/callback",
          eventsUrl: "https://paws.example/webhooks/slack",
          connection: null,
          capabilities: null,
          login: { teamId: "T111111", teamName: "Acme" },
        },
      }),
    );
    await visit(
      admin,
      width,
      "integrations-admin",
      "/dashboard/workspace/integrations",
      "Integrations",
    );
    const github = admin.locator("#workspace-github-integration");
    await expect(github.locator(".pill")).toHaveText("Connected");
    await expect(github).toContainText("acme");
    await expect(github.getByRole("button", { name: /Sign in|Refresh/ })).toHaveCount(0);
    await expect(github.getByLabel("Match acme/app to Team")).toBeChecked();
    await expect(github.getByLabel("Match acme/site to Team")).not.toBeChecked();
    await expect(github.getByRole("button", { name: "Save repository access" })).toBeVisible();
    const slack = admin.locator("#workspace-slack-integration");
    await expect(slack.locator("[data-slack-status]")).toContainText("Acme (T111111)");
    await expect(
      slack.getByRole("button", { name: "Use the paws login slack connection" }),
    ).toBeVisible();
    await admin.unroute("**/api/workspaces/slack");
    await admin.route("**/api/workspaces/slack", (route) =>
      route.fulfill({
        json: {
          configured: true,
          reconnect: "Slack could not refresh its token. Reconnect Slack.",
          redirectUrl: "https://paws.example/oauth/slack/callback",
          eventsUrl: "https://paws.example/webhooks/slack",
          connection: { teamId: "T111111", teamName: "Acme", appId: "A1", botUserId: "B1" },
          capabilities: { missing: [], threads: { ready: true } },
        },
      }),
    );
    await admin.route("**/api/workspaces/slack/links*", (route) =>
      route.fulfill({
        json: {
          links: [
            { slackUserId: "U0ADA", channelId: "C0ONE", userId: "u1", name: "Ada", active: true },
            { slackUserId: "U0BOB", channelId: "C0ONE", userId: "u2", name: "Bob", active: false },
          ],
        },
      }),
    );
    await visit(
      admin,
      width,
      "integrations-slack-reconnect",
      "/dashboard/workspace/integrations",
      "Integrations",
    );
    await expect(slack.locator("[data-slack-reconnect]")).toHaveText(
      "Slack could not refresh its token. Reconnect Slack.",
    );
    await expect(slack.locator('[data-slack="reconnect"]')).toBeVisible();
    await expect(slack.locator("[data-slack-pill]")).toHaveText("Needs attention");
    await expect(slack.locator('[data-slack-link="U0BOB"]')).toContainText("Paws access revoked");
    await expect(slack.locator('[data-slack-revoke="U0ADA"]')).toBeVisible();
    await slack.screenshot({ path: join(out, `integrations-slack-card-${width}.png`) });
    await admin.unroute("**/api/workspaces/slack/links*");
    await page.route("**/api/workspaces/slack/link", (route) =>
      route.fulfill({
        json: {
          connected: true,
          link: { teamId: "T111111", channelId: "C0ONE", slackUserId: "U0ADA" },
        },
      }),
    );
    await visit(
      page,
      width,
      "settings-account-slack",
      "/dashboard/settings/account",
      "Your account",
    );
    await expect(page.locator("#workspace-slack-link [data-slack-link]")).toContainText("U0ADA");
    await expect(page.locator("#workspace-slack-link [data-slack-unlink]")).toBeVisible();
    await page.locator("#workspace-slack-link").screenshot({
      path: join(out, `settings-account-slack-section-${width}.png`),
    });
    await page.unroute("**/api/workspaces/slack/link");
    await slack.screenshot({ path: join(out, `integrations-slack-links-${width}.png`) });
    await admin.unroute("**/api/workspaces/slack");
    let slackApp = false;
    await admin.route("**/api/settings/slack-app", (route) => {
      slackApp = true;
      return route.fulfill({ json: { ok: true } });
    });
    await admin.route("**/api/workspaces/slack", (route) =>
      route.fulfill({
        json: {
          configured: slackApp,
          environment: false,
          redirectUrl: "https://paws.example/oauth/slack/callback",
          eventsUrl: "https://paws.example/webhooks/slack",
          connection: null,
          capabilities: null,
        },
      }),
    );
    await visit(
      admin,
      width,
      "integrations-slack-app",
      "/dashboard/workspace/integrations",
      "Integrations",
    );
    await slack.getByRole("button", { name: "Set up Slack" }).click();
    await expect(slack.getByText("https://paws.example/webhooks/slack")).toBeVisible();
    await slack.getByLabel("Client ID").fill("123.456");
    await expect(slack.getByLabel("Client secret")).toHaveAttribute("type", "password");
    await slack.getByLabel("Client secret").fill("synthetic-client-secret");
    await slack.getByLabel("Signing secret").fill("synthetic-signing-secret");
    await slack.getByRole("button", { name: "Save" }).click();
    await expect(slack.locator("[data-slack-notice]")).toHaveText("Saved");
    await expect(slack.getByRole("button", { name: "Add to Slack" })).toBeVisible();
    await admin.screenshot({
      path: join(out, `integrations-slack-app-saved-${width}.png`),
      fullPage: true,
    });
    await admin.unroute("**/api/settings/slack-app");
    await admin.unroute("**/api/workspaces/slack");
    await admin.unroute("**/api/workspaces/github-connect");
    await admin.unroute("**/api/workspaces/github-setup*");
    for (const [reader, name, canManage] of [
      [admin, "settings-agent-accounts", true],
      [page, "settings-agent-accounts-member", false],
    ] as const) {
      await reader.route("**/api/runners/agent-accounts", (route) =>
        route.fulfill({ json: { canManage, accounts: AGENT_ACCOUNTS } }),
      );
      await visit(reader, width, name, "/dashboard/settings/agent-accounts", "Agent accounts");
      await expect(reader.locator("#agent-account-settings li")).toHaveCount(3);
      await expect(reader.locator("[data-account-manage]")).toHaveCount(canManage ? 3 : 0);
      const last = await reader.locator("#agent-account-settings li").last().boundingBox();
      expect(last!.y + last!.height).toBeLessThanOrEqual(900);
      await expect(reader.locator("#agent-account-settings")).toContainText(
        "API key · billed per use",
      );
      if (canManage) {
        await reader.route("**/api/runners/agent-accounts/A2/api-key", (route) =>
          route.fulfill({
            status: 400,
            json: { error: "This key was not accepted by Anthropic." },
          }),
        );
        const card = reader.locator('[data-account-id="A2"]');
        const status = card.locator(".ds-status");
        const signedOutColumn = (await status.boundingBox())!.x;
        const extraUsage = reader.locator('[data-account-id="A1"] .ds-status');
        await expect(extraUsage).toHaveText("On extra usage");
        const usageStatus = (await extraUsage.boundingBox())!;
        expect(usageStatus.x).toBe(signedOutColumn);
        expect(usageStatus.height).toBe(28);
        const manage = card.locator("[data-account-manage]");
        const actionColumn = (await manage.boundingBox())!;
        await card.getByRole("button", { name: "Manage Personal" }).click();
        await expect(card.locator(".acct-detail")).toBeEmpty();
        expect((await status.boundingBox())!.x).toBe(signedOutColumn);
        expect((await manage.boundingBox())!.x + (await manage.boundingBox())!.width).toBeCloseTo(
          actionColumn.x + actionColumn.width,
        );
        await card.getByRole("button", { name: "Use an API key" }).click();
        await expect(card.getByPlaceholder("Anthropic API key")).toBeVisible();
        await card.getByPlaceholder("Anthropic API key").fill("sk-ant-api03-rejected");
        await card.getByRole("button", { name: "Save key" }).click();
        await expect(card.locator("[data-account-error]")).toHaveText(
          "This key was not accepted by Anthropic.",
        );
        await expect(card.getByPlaceholder("Anthropic API key")).toHaveValue("");
        await expect(reader.locator("#agent-account-settings .acct-panel")).toHaveCount(1);
        await reader.screenshot({
          path: join(out, `agent-account-api-key-${width}.png`),
          fullPage: true,
        });
        await reader.unroute("**/api/runners/agent-accounts/A2/api-key");
      }
      await reader.unroute("**/api/runners/agent-accounts");
    }
    for (const [agent, provider, link] of [
      ["grok", "xAI", "https://accounts.x.ai/device"],
      ["opencode", "OpenCode Console", "https://opencode.ai/auth/device"],
    ] as const) {
      await admin.route("**/api/runners/agent-accounts", (route) =>
        route.fulfill({
          json: {
            canManage: true,
            accounts: [{ ...AGENT_ACCOUNTS[2], id: "D1", agent, credential: null, usage: null }],
          },
        }),
      );
      await admin.route("**/api/runners/agent-accounts/D1/device", (route) =>
        route.fulfill({
          json:
            route.request().method() === "POST"
              ? {
                  userCode: "WXYZ-2468",
                  verificationUri: link,
                  interval: 5,
                  expiresAt: Date.now() + 600_000,
                }
              : { state: "pending" },
        }),
      );
      await visit(
        admin,
        width,
        `settings-agent-accounts-${agent}`,
        "/dashboard/settings/agent-accounts",
        "Agent accounts",
      );
      await admin.getByRole("button", { name: "Sign in", exact: true }).click();
      const dialog = admin.getByRole("dialog");
      await expect(dialog.locator("[data-device-code]")).toHaveText("WXYZ-2468");
      await expect(dialog.getByRole("link", { name: `Open ${provider} sign-in` })).toHaveAttribute(
        "href",
        link,
      );
      await expect(dialog.getByRole("button", { name: "Copy code" })).toBeVisible();
      await expect(dialog).toContainText("Waiting for you to approve");
      await expect(admin.locator("pre, [data-agent-terminal]")).toHaveCount(0);
      await admin.screenshot({ path: join(out, `agent-device-${agent}-${width}.png`) });
      await dialog.locator("[data-device-close]").click();
      await admin.unroute("**/api/runners/agent-accounts/D1/device");
      await admin.unroute("**/api/runners/agent-accounts");
    }
    await admin.context().close();
    expect(requests.filter((request) => request.path.startsWith("/api/status"))).toEqual([]);

    current = `links@${width}`;
    await follow(
      page,
      "/dashboard/issues/PAS-1?from=linear#question",
      "/dashboard/issues/PAS-1?from=linear#question",
      "PAS-1",
    );
    await follow(page, "/dashboard/runs/{run}", "/dashboard/issues/PAS-1", "PAS-1");
    await follow(
      page,
      "/dashboard/sessions/session-mine#question",
      "/dashboard/issues/PAS-1#question",
      "PAS-1",
    );
    await follow(page, "/dashboard/verdicts/PAS-1", "/dashboard/issues/PAS-1", "PAS-1");
    await follow(
      page,
      "/dashboard/questions/q-PAS-1",
      "/dashboard/questions/q-PAS-1",
      "Which way?",
    );
    await follow(page, "/evidence/{evidence}", "/dashboard/evidence/{evidence}", "PAS-1");
    await follow(page, "/dashboard/epics", "/dashboard/epics");
    await follow(page, "/dashboard/runs", "/dashboard/issues");
    await follow(
      page,
      `/dashboard/runs/${f.runs["PAS-2"]}`,
      `/dashboard/runs/${f.runs["PAS-2"]}`,
      "Link not found",
    );
    await follow(page, "/dashboard/issues/PAS-2", "/dashboard/issues/PAS-2", "Issue not found");

    current = `issue-search@${width}`;
    await page.goto(`${f.origin}/dashboard/issues?q=PAS-7`);
    const search = page.locator("#issue-search");
    await expect(search).toHaveValue("PAS-7");
    await expect(page.locator(".issue-row:visible")).toHaveCount(1);
    await expect(page.locator('.issue-row[data-issue-id="PAS-7"]')).toBeVisible();
    await search.fill("no such issue");
    await expect(page).toHaveURL(`${f.origin}/dashboard/issues?q=no+such+issue`);
    await expect(page.locator(".issue-filter-empty")).toBeVisible();
    await search.fill("");
    await expect(page).toHaveURL(`${f.origin}/dashboard/issues`);
    await expect(page.locator(".issue-filter-empty")).toBeHidden();
    await expect(page.locator(".issue-row:visible")).toHaveCount(
      await page.locator(".issue-row").count(),
    );
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await page.keyboard.press("/");
    await expect(search).toBeFocused();

    current = `history@${width}`;
    await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
    await page.goto(`${f.origin}/dashboard/questions`);
    await page.goBack();
    await expect(page).toHaveURL(`${f.origin}/dashboard/issues/PAS-1`);
    await expect(page.locator("#content")).toContainText("PAS-1");
    await page.goForward();
    await expect(page).toHaveURL(`${f.origin}/dashboard/questions`);
    await expect(page.locator("#content h1").first()).toHaveText("Questions");

    current = `stale@${width}`;
    let delayed = 0;
    await page.route(/\/api\/issues\/PAS-3$/, async (route) => {
      delayed++;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await route.fulfill({ status: delayed === 1 ? 404 : 500, json: { error: "late" } });
    });
    await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
    await expect(page.locator("#content")).toContainText("PAS-1");
    await page.evaluate(() => {
      history.pushState(null, "", "/dashboard/issues/PAS-3");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.evaluate(() => {
      history.pushState(null, "", "/dashboard/questions");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.locator("#content h1").first()).toHaveText("Questions");
    await page.waitForTimeout(2_000);
    await expect(page.locator("#content h1").first()).toHaveText("Questions");
    await expect(page.locator("#content")).not.toContainText("Issue not found");
    await page.unroute(/\/api\/issues\/PAS-3$/);

    current = `keyboard@${width}`;
    await page.goto(`${f.origin}/dashboard/issues`);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
    if (width < 768) {
      await expect(async () => {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await expect(page.getByRole("dialog", { name: "Paws navigation" })).toBeVisible({
          timeout: 1_000,
        });
      }).toPass();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();
    }

    current = `transcript@${width}`;
    await page.goto(`${f.origin}/dashboard/runs/${f.runs["PAS-1"]}/transcript`);
    await expect(page.locator("body")).not.toBeEmpty();
    await page.screenshot({ path: join(out, `transcript-${width}.png`), fullPage: true });
    await page.context().close();
  }

  const page = await open(1440);
  current = "retry-closeout@1440";
  await f.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.question)
        .set({ kind: "closeout-help", options: ["Retry Closeout"] })
        .where(eq(q.t.question.id, "q-PAS-1")),
    ),
  );
  await page.goto(`${f.origin}/dashboard/questions/q-PAS-1`);
  const card = page.locator("#q-q-PAS-1");
  const retry = card.getByRole("button", { name: /Retry Closeout/ });
  await expect(retry).toBeVisible();
  await page.screenshot({ path: join(out, "retry-closeout-1440.png"), fullPage: true });
  const posted = page.waitForResponse((response) =>
    response.url().endsWith("/api/questions/answer"),
  );
  await retry.click();
  const answered = await posted;
  expect(answered.status()).toBe(200);
  expect(answered.request().headers()["x-paws-csrf"]).toBe(f.csrfToken);
  expect(answered.request().postDataJSON()).toEqual({
    questionId: "q-PAS-1",
    answer: "Retry Closeout",
  });
  await expect(card.locator("[role=status]")).toHaveText("Answered");
  expect(f.answers).toEqual([
    {
      questionId: "q-PAS-1",
      answer: "Retry Closeout",
      answeredBy: "member",
      answeredByName: "Member",
    },
  ]);

  current = "revoked@1440";
  await page.goto(`${f.origin}/dashboard/issues/PAS-1`);
  await expect(page.locator("#content")).toContainText("Fixture PAS-1");
  f.revoke();
  await page.reload();
  await expect(page.locator("#content")).toContainText("Issue not found");
  await page.screenshot({ path: join(out, "revoked-1440.png"), fullPage: true });

  expect(errors).toEqual([]);
  await Bun.write(join(out, "network.json"), JSON.stringify(requests, null, 2));
  await Bun.write(join(out, "pages.json"), JSON.stringify(visits, null, 2));
  await Bun.write(join(out, "old-links.json"), JSON.stringify(links, null, 2));
  console.log(
    `PASS: dashboard pages, old links, history, stale responses, keyboard, Retry Closeout and revocation. Evidence in ${out}`,
  );
}
