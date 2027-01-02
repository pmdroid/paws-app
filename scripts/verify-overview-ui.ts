import {
  fixtureProvider,
  overviewOf,
  fullStatusFixture,
  type FullStatus,
} from "../src/dashboard/test/fixtures";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import { shown } from "../src/dashboard/test/place";
import { gitHubSession } from "../test/dashboard-screens/code-host";
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: verify-overview-ui.ts <screenshot dir> [--before]");
const before = process.argv.includes("--before");
mkdirSync(directory, { recursive: true });

type StatusItem = FullStatus["items"][number];
type StatusItemEvent = NonNullable<StatusItem["timeline"]>[number];

const full = fullStatusFixture();
full.source = "live";
full.mergeQueue[0]!.ciWait = { head: null, startedAt: null, checks: [], passed: 4, total: 6 };
const minute = 60_000;
full.mergedTimes = {
  since: new Date(Date.parse(full.generatedAt) - 24 * 60 * minute).toISOString(),
  merged: 63,
  medianMs: 57 * minute,
  p90Ms: 494 * minute,
  states: [
    { state: "queued", ms: 62 * minute },
    { state: "verifying", ms: 45 * minute },
    { state: "running", ms: 34 * minute },
    { state: "awaiting_input", ms: 9 * minute },
    { state: "merge_queue", ms: 7 * minute },
  ],
};
const at = (minutes: number) =>
  new Date(Date.parse(full.generatedAt) - minutes * 60_000).toISOString();
const byId = (id: string) => full.items.find((entry) => entry.id === id)!;
const event = (minutes: number, from: string, to: string, name: string): StatusItemEvent => ({
  at: at(minutes),
  kind: "transition",
  from,
  to,
  event: name,
  reason: null,
  actor: null,
});
const running = (runner: string, minutes: number, activeMinutes: number) => ({
  doing: { kind: "running" as const, runners: [runner], since: at(minutes), stalled: false },
  activeMs: activeMinutes * 60_000,
});
const extra = (id: string, title: string, patch: Partial<StatusItem>): StatusItem => ({
  ...byId("ENG-102"),
  id,
  title,
  runId: null,
  branch: null,
  timeline: [],
  pr: null,
  source: { label: "Linear", url: `https://linear.app/acme/issue/${id}` },
  links: [],
  ...patch,
});

Object.assign(byId("ENG-102"), {
  ...running("agentbox", 8, 74),
});
Object.assign(byId("ENG-101"), {
  mergeQueue: { position: 1, total: 1, ahead: null, repository: "acme/platform" },
});
Object.assign(byId("ENG-104"), { held: { reason: "blocked", blockers: ["ENG-101", "ENG-103"] } });
full.items.push(
  extra("ENG-105", "Rate-limit export downloads", {
    state: "verifying",
    agent: "Claude",
    ...running("agentbox", 6, 52),
  }),
  extra("ENG-106", "Audit log filters by actor", {
    state: "running",
    agent: "Codex",
    ...running("runner-2", 21, 21),
  }),
  extra("ENG-107", "Export retention settings page", {
    state: "queued",
    agent: "Claude",
    queue: { position: 1, busySlots: 4, totalSlots: 4 },
    doing: { kind: "slot", runners: [], since: at(12), stalled: false },
    activeMs: 0,
  }),
  extra("ENG-98", "Audit export CSV header order", {
    state: "merged",
    agent: "Claude",
    pr: { number: 471, url: "https://github.com/acme/platform/pull/471" },
    timeline: [event(190, "merge_queue", "merged", "merged")],
  }),
);
full.items.push(
  extra("ENG-97", "Drop the export beta flag", { state: "stopped", agent: "Claude" }),
);
Object.assign(byId("ENG-99"), { timeline: [event(55, "merge_queue", "merged", "merged")] });

full.mergeQueue.push({ ...full.mergeQueue[0]!, itemId: "ENG-105", waitingFor: "closeout" });
full.questions.push({ ...full.questions[0]!, id: "Q-merge", itemId: "ENG-101" });
const origin = () => `http://127.0.0.1:${server.port}/dashboard`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return localSessionResponse("ui-fixture");
    if (path === "/api/runners")
      return Response.json({
        setupRequired: false,
        workspaceReady: true,
        runners: [
          {
            id: "build",
            name: "agentbox",
            status: "active",
            idle: false,
            slots: { used: 2, total: 3 },
            metrics: { reportedAt: Date.now() },
          },
        ],
      });
    if (path === "/api/work")
      return Response.json({
        canStart: true,
        repositories: ["acme/platform"],
      });
    if (path === "/api/work/proposals" && request.method === "GET")
      return Response.json({
        proposals: [
          {
            itemId: "proposal",
            key: "PAW-121",
            title: "Audit slow checks",
            brief: "Review check timings.",
            repository: "acme/platform",
            version: 1,
          },
        ],
      });
    if (path === "/api/metrics") return Response.json({ from: 0, to: 1, series: [] });
    if (path === "/api/metrics/stages") return Response.json({ items: [], checks: [] });
    return (
      (await handleStatusRequest(request, {
        provider: fixtureProvider(full),
        csrfToken: "ui-fixture",
      })) ?? new Response(null, { status: 404 })
    );
  },
});
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
});
const errors: string[] = [];
const prefix = before ? "before" : "after";
try {
  for (const [width, scheme] of [
    [1440, "light"],
    [1440, "dark"],
    [390, "light"],
  ] as const) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(origin());
    if (before) {
      await expect(page.getByRole("heading", { level: 2, name: /Needs you/ })).toBeVisible();
      await page.screenshot({
        path: join(directory, prefix + "-overview-" + width + "-" + scheme + ".png"),
      });
      await page.close();
      continue;
    }
    const inbox = page.locator(".inbox");
    const first = inbox.locator(".inbox-item").first();
    await expect(first).toBeVisible();
    if (width === 390) await first.click();
    const reader = inbox.locator(".inbox-reader");
    const transcript = reader.locator(".inbox-native");
    await expect(transcript).toBeVisible();
    const disclosure = reader.getByRole("button", { name: "Expand issue details" });
    const body = reader.locator("#inbox-details-body");
    await expect(body).toBeHidden();
    const bounds = await transcript.boundingBox();
    await disclosure.click();
    await expect(body).toBeVisible();
    expect(await transcript.boundingBox()).toEqual(bounds);
    await page.keyboard.press("Escape");
    await expect(body).toBeHidden();
    await reader.getByRole("button", { name: "Mark as unread" }).click();
    await expect(reader.getByRole("button", { name: "Mark as read" })).toBeVisible();
    if (width === 390) {
      await reader.getByRole("button", { name: "Back to inbox" }).click();
      await expect(first).toBeVisible();
    } else {
      const next = inbox.locator(".inbox-item").nth(1);
      await next.click();
      await expect(next).toHaveAttribute("aria-current", "true");
      await expect(transcript).toBeVisible();
      await expect(reader.locator(".inbox-head code")).toHaveText(
        (await next.getAttribute("data-thread")) ?? "",
      );
      await first.click();
      await expect(transcript).toBeVisible();
    }
    await page.screenshot({
      path: join(directory, prefix + "-inbox-" + width + "-" + scheme + ".png"),
    });
    const board = origin() + "/issues";
    await page.goto(board);
    await expect(page.locator(".kb-view")).toBeVisible();
    const proposal = page.getByRole("button", { name: "Edit backlog item PAW-121" });
    await expect(proposal).toBeAttached();
    await page.screenshot({
      path: join(directory, prefix + "-issues-" + width + "-" + scheme + ".png"),
    });
    if (width === 1440) {
      await proposal.click();
      const panel = page.locator("#new-work-panel");
      await expect(panel.locator('input[name="title"]')).toHaveValue("Audit slow checks");
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
      await page.getByRole("button", { name: "Display options" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Show backlog" }).click();
      await expect(proposal).toHaveCount(0);
      const lane = page.locator('[data-lane="cancelled"]');
      const dropped = page.locator('[data-card="ENG-97"]');
      await expect(lane).toHaveCount(0);
      await expect(dropped).toHaveCount(0);
      await page.getByRole("menuitemcheckbox", { name: "Show cancelled" }).click();
      await expect(lane.locator('[data-card="ENG-97"]')).toHaveCount(1);
      await page.reload();
      await expect(lane.locator(".kb-card")).toHaveCount(1);
      await expect(dropped).toHaveCount(1);
      await expect(page.locator('[data-lane="done"] [data-card="ENG-98"]')).toHaveCount(1);
      await page.goto(`${board}?view=list`);
      const listed = page.getByText("Drop the export beta flag").first();
      await expect(listed).toBeVisible();
      await page.goto(board);
      await page.getByRole("button", { name: "Display options" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Show cancelled" }).click();
      await expect(lane).toHaveCount(0);
      await page.goto(`${board}?view=list&state=cancelled`);
      await expect(page.getByText("Rate-limit export downloads").first()).toBeVisible();
      await expect(listed).toHaveCount(0);
      await page.goto(board);
      await page.getByRole("searchbox", { name: "Search work" }).fill("ENG-105");
      await expect(page.locator(".kb-card")).toHaveCount(1);
      await expect(page.locator(".kb-card")).toContainText("Rate-limit export downloads");
    }
    if (width === 1440 && scheme === "light") {
      const paused = overviewOf(full);
      const item = paused.issues.find((issue) => issue.id === "ENG-102")!;
      Object.assign(item, {
        workItemId: "paused-item",
        version: 7,
        ...shown("resume"),
        repository: "acme/platform",
      });
      await page.route("**/api/overview", (route) => route.fulfill({ json: paused }));
      await page.route("**/api/execution-controls?*", (route) =>
        route.fulfill({ json: { available: true, actions: ["resume"] } }),
      );
      let submitted: unknown;
      await page.route("**/api/execution-controls", (route) => {
        submitted = route.request().postDataJSON();
        return route.fulfill({ json: { applied: false, queued: true } });
      });
      await page.goto(board);
      await page.getByRole("searchbox", { name: "Search work" }).fill("ENG-102");
      await expect(page.locator(".overview-grid")).toHaveCount(1);
      await page.getByRole("button", { name: "Resume: ENG-102" }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "Request sent for ENG-102." }),
      ).toBeVisible();
      expect(submitted).toEqual({
        itemId: "paused-item",
        workItemId: "paused-item",
        version: 7,
        action: "resume",
      });
      Object.assign(item, { workItemId: "failed-item", ...shown("retry"), version: 8 });
      await page.goto(board);
      await page.getByRole("button", { name: "Retry: ENG-102" }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "Retry requested for ENG-102." }),
      ).toBeVisible();
      expect(submitted).toEqual({
        itemId: "failed-item",
        workItemId: "failed-item",
        version: 8,
        action: "restart_failed",
      });
    }
    if (!before && width === 390) {
      full.trackerAlerts = [
        {
          id: "issue-provider:orbit",
          label: "Orbit",
          text: "Orbit has missed webhook deliveries.",
          fix: "Check webhook settings in Orbit.",
          lastOkAt: at(40),
        },
      ];
      await page.goto(board);
      const alerts = page.getByRole("alert", { name: "Issue tracker alerts" });
      const webhook = alerts.locator("[data-tracker-alert]");
      const pluginLink = webhook.getByRole("link", { name: "Open Orbit" });
      await expect(webhook.locator("summary")).toHaveText("Orbit has missed webhook deliveries.");
      await expect(pluginLink).toBeHidden();
      await webhook.locator("summary").click();
      await expect(pluginLink).toHaveAttribute(
        "href",
        "/dashboard/workspace/plugins/issue-provider/orbit",
      );
      await expect(alerts).toContainText("Check webhook settings in Orbit.");
      await expect(alerts).not.toContainText("requests left this hour");
      await expect(pluginLink).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
    if (!before && scheme === "light") {
      const review = overviewOf(full);
      const question = review.questions.find((entry) => entry.itemId === "ENG-103")!;
      const issue = review.issues.find((entry) => entry.id === question.itemId)!;
      issue.title = "Review launcher cleanup ".repeat(20);
      question.linkAsk = {
        kind: "rounds",
        detail: "Failed replacement target validation. ".repeat(100),
        title: "Review rounds ran out",
        review: { failedRounds: 2, openFindings: 9 },
      };
      await page.route("**/api/overview", (route) => route.fulfill({ json: review }));
      await page.goto(board);
      const row = page
        .locator(".overview-grid")
        .filter({ has: page.locator('[data-overview-open="ENG-103"]') });
      await expect(row.locator(".overview-detail")).toHaveText(
        "2 review rounds failed · 9 open findings",
      );
      await expect(row.getByRole("link", { name: "Answer question: ENG-103" })).toHaveAttribute(
        "href",
        "/dashboard/issues/ENG-103#review-rounds",
      );
      await page.getByRole("searchbox", { name: "Search work" }).fill("replacement target");
      await expect(page.locator(".overview-grid")).toHaveCount(1);
      await expect(row).toBeVisible();
      expect(
        await row
          .locator(".overview-title > span")
          .evaluate(
            (title) =>
              title.clientHeight <= Math.ceil(3 * parseFloat(getComputedStyle(title).lineHeight)),
          ),
      ).toBe(true);
      await page.route("**/api/auth/session", (route) => route.fulfill({ json: gitHubSession }));
      await page.goto(`${origin()}/workspace/health`);
      const services = page.getByRole("region", { name: "GitHub", exact: true });
      await expect(services).toContainText("GitHub rate limit");
      await expect(page.locator('[data-perf-budget="linear"]')).toHaveCount(0);
      await page.screenshot({ path: join(directory, `after-performance-${width}.png`) });
    }
    await page.close();
  }
  expect(errors).toEqual([]);
  console.log(`Overview checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
