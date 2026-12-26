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
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: verify-overview-ui.ts <screenshot dir> [--before]");
const before = process.argv.includes("--before");
mkdirSync(directory, { recursive: true });

type StatusItem = FullStatus["items"][number];
type StatusItemEvent = NonNullable<StatusItem["timeline"]>[number];

const full = fullStatusFixture();
full.source = "live";
full.mergeQueue[0]!.detail = "CI 4 of 6 checks";
const minute = 60_000;
full.linearBudget = {
  requestsRemaining: 4999,
  requestsLimit: 5000,
  resetAt: null,
  holdUntil: null,
};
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
  links: [{ label: "Linear", href: `https://linear.app/acme/issue/${id}` }],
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
        modes: ["code", "plan"],
      });
    if (path === "/api/work/proposals" && request.method === "GET")
      return Response.json({
        proposals: [
          {
            itemId: "proposal",
            key: "PAW-121",
            title: "Audit slow checks",
            brief: "Review check timings.",
            mode: "plan",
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
    await expect(page.getByRole("heading", { level: 2, name: /Needs you/ })).toBeVisible();
    if (!before) {
      await expect(page.locator("h1")).toHaveCount(1);
      await expect(page.getByRole("heading", { name: "Intake", exact: true })).toHaveCount(0);
      await expect(page.getByText("requests left this hour")).toHaveCount(0);
      const stats = page.getByRole("region", { name: "Last 24 hours" });
      await expect(stats.locator("dd")).toHaveText(["63", "57 min", "8 h 14 min"]);
      await expect(stats.getByRole("table")).toHaveCount(0);
      await expect(stats.locator(".merged-duration-bar")).toHaveCSS("height", "8px");
      await expect(stats.getByRole("listitem")).toHaveText([
        "Queued 62 min",
        "Closeout 45 min",
        "Working 34 min",
        "Awaiting input 9 min",
        "Merge queue 7 min",
      ]);
      const segments = await stats.locator(".merged-duration-segment").all();
      const bounds = await Promise.all(segments.map((segment) => segment.boundingBox()));
      expect(bounds[0]!.width / bounds[2]!.width).toBeCloseTo(62 / 34, 2);
      await expect(page.locator(".ds-group")).toHaveText([
        "Needs you2",
        "In flight3",
        "Merge queue1",
        "Queued2",
        "Finished2",
      ]);
      await expect(page.locator("[data-overview-count]")).toHaveText(["2", "3", "1", "2", "2"]);
      await expect(page.getByRole("link", { name: "Answer question: ENG-101" })).toHaveAttribute(
        "href",
        "/dashboard/issues/ENG-101#issue-questions",
      );
      await expect(page.locator("#attention-heading + .ds-row")).toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(page.locator(".overview-home")).toContainText(
        "How long should export download links stay valid?",
      );
      if (width === 1440) {
        await page.getByRole("button", { name: "Expand menu" }).click();
        await expect(page.locator(".ds-nav-count").filter({ hasText: /^1$/ })).toBeVisible();
        await page.getByRole("button", { name: "Collapse menu" }).click();
        const search = page.getByRole("searchbox", { name: "Search work" });
        await page.keyboard.press("/");
        await expect(search).toBeFocused();
        await search.fill(byId("ENG-102").title);
        await expect(page.locator(".overview-grid")).toHaveCount(1);
        await search.fill("");
        const status = page.locator(".overview-filters button").filter({ hasText: "In flight" });
        await status.click();
        await expect(page.locator(".overview-grid")).toHaveCount(3);
        await status.blur();
        await page.keyboard.press("j");
        await expect(
          page.locator(".overview-grid[data-selected=true] [data-overview-open]"),
        ).toHaveText("ENG-105");
        await page.locator("#flight-heading button").click();
        await expect(page.locator(".overview-grid")).toHaveCount(0);
        await page.locator(".overview-filters button").filter({ hasText: "All" }).click();
        await expect(page.locator(".overview-grid")).toHaveCount(10);
        await page.locator('.overview-filters button[aria-pressed="true"]').blur();
        await expect(page.getByText("2 of 3 slots busy")).toBeVisible();
        await page.locator(".overview-proposal button").first().click();
        const panel = page.locator("#new-work-panel");
        await expect(panel).toBeVisible();
        await expect(panel.locator('input[name="title"]')).toHaveValue("Audit slow checks");
        await page.keyboard.press("Escape");
        await expect(panel).toBeHidden();
        await page.locator(".overview-proposal button").first().blur();
      }
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
    }
    if (!before && width === 390)
      await page.getByRole("region", { name: "Last 24 hours" }).scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(directory, `${prefix}-overview-${width}-${scheme}.png`),
      fullPage: before,
    });
    if (!before && width === 1440 && scheme === "light") {
      const current = page.locator('.overview-grid[data-selected="true"]');
      const id = () => current.locator("[data-overview-open]");
      const first = await id().textContent();
      const second = await page.locator("[data-overview-open]").nth(1).textContent();
      await page.keyboard.press("j");
      await expect(id()).toHaveText(second!);
      byId("ENG-107").state = "merge_queue";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator('[data-overview-count="merge"]')).toHaveText("2");
      await expect(page.locator(".ds-nav-count").filter({ hasText: /^2$/ })).toHaveCount(1);
      await expect(id()).toHaveText(second!);
      byId("ENG-107").state = "queued";
      await page.keyboard.press("k");
      await expect(id()).toHaveText(first!);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/issues/${first}$`));
      for (const [keys, path] of [
        [["a"], "/issues/ENG-103#issue-questions"],
        [["g", "i"], "/issues"],
        [["g", "m"], "/merge-queue"],
      ] as const) {
        await page.goto(origin());
        await expect(current).toBeVisible();
        for (const key of keys) await page.keyboard.press(key);
        await expect(page).toHaveURL(new RegExp(`${path}$`));
      }
      await expect(page.locator("#content")).toContainText("Rate-limit export downloads");
      await expect(page.locator(".ds-nav-count").filter({ hasText: /^1$/ })).toHaveCount(1);
      await page.goto(origin());
      await expect(current).toBeVisible();
      await page.keyboard.press("?");
      await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
      const paused = overviewOf(full);
      const item = paused.issues.find((issue) => issue.id === "ENG-102")!;
      Object.assign(item, {
        workItemId: "paused-item",
        version: 7,
        state: "stopped",
        workState: "paused",
        repository: "acme/platform",
      });
      await page.route("**/api/overview", (route) => route.fulfill({ json: paused }));
      let submitted: unknown;
      await page.route("**/api/execution-controls", (route) => {
        submitted = route.request().postDataJSON();
        return route.fulfill({ json: { applied: false, queued: true } });
      });
      await page.goto(origin());
      await page.getByLabel("Filter by repository").selectOption("acme/platform");
      await expect(page.locator(".overview-grid")).toHaveCount(1);
      await page.getByRole("button", { name: "Resume: ENG-102" }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "Resume requested for ENG-102." }),
      ).toBeVisible();
      expect(submitted).toEqual({
        itemId: "paused-item",
        workItemId: "paused-item",
        version: 7,
        action: "resume",
      });
      Object.assign(item, { workItemId: "failed-item", workState: "failed", version: 8 });
      await page.goto(origin());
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
      full.intake = [
        {
          issue: "ENG-301",
          title: "Export audit log as CSV",
          receivedAt: at(4),
          nextAttemptAt: null,
          attempts: 1,
          lastError: "unbroken-error-".repeat(12),
        },
      ];
      full.linearWebhook = {
        warning: "Linear has missed webhook deliveries.",
        fix: "Check webhook settings in Linear.",
        lastVerifiedAt: at(40),
      };
      full.linearBudget!.holdUntil = at(-15);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      const alerts = page.getByRole("alert", { name: "Linear and intake alerts" });
      const webhook = alerts.locator("#overview-webhook");
      const integrations = webhook.getByRole("link", { name: "Open integrations" });
      await expect(webhook.locator("summary")).toHaveText("Linear webhooks are delayed.");
      await expect(integrations).toBeHidden();
      await webhook.locator("summary").click();
      await expect(integrations).toHaveAttribute("href", "/dashboard/workspace/integrations");
      await expect(alerts).toContainText("Linear has missed webhook deliveries.");
      await expect(alerts).toContainText("Linear rate limit: waiting until");
      await expect(alerts).not.toContainText("requests left this hour");
      await alerts.getByText("Intake: 1 waiting", { exact: false }).click();
      await expect(alerts.getByText("Export audit log as CSV")).toBeVisible();
      full.intake[0]!.attempts = 2;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(alerts.getByText(/2 failed attempts/)).toBeVisible();
      await expect(integrations).toBeVisible();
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
      await page.goto(origin());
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
              title.clientHeight <= Math.ceil(2 * parseFloat(getComputedStyle(title).lineHeight)),
          ),
      ).toBe(true);
      await page.goto(`${origin()}/workspace/performance`);
      const services = page.getByRole("region", { name: "Linear, GitHub and the dashboard" });
      await expect(services).toContainText("4,999 of 5,000 left");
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
