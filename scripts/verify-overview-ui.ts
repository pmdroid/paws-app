import {
  fixtureProvider,
  fullStatusFixture,
  type FullStatus,
} from "../src/dashboard/test/fixtures";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: verify-overview-ui.ts <screenshot dir> [--before]");
const before = process.argv.includes("--before");
mkdirSync(directory, { recursive: true });

type StatusItem = FullStatus["items"][number];
type StatusItemEvent = NonNullable<StatusItem["timeline"]>[number];

const full = fullStatusFixture();
full.source = "live";
full.mergeQueue[0]!.detail = "CI 4 of 6 checks";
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
  timeline: [
    event(80, "queued", "running", "dispatched"),
    event(40, "running", "verifying", "turn_ended"),
    event(30, "verifying", "merge_queue", "closeout_accepted"),
    { ...event(9, "merge_queue", "queued", "restart"), kind: "restart", reason: "conflict" },
    event(8, "queued", "running", "dispatched"),
  ],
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

const additionalAsks = [
  [
    "ENG-108",
    "Export to a private bucket",
    "Use the existing storage bucket or create a new one?",
    "question",
    52,
  ],
  [
    "ENG-109",
    "Verify accessibility of the export UI",
    "Review the keyboard focus screenshots",
    "screenshots",
    180,
  ],
  [
    "ENG-110",
    "Prune expired export events",
    "Can migration history be dropped after 30 days?",
    "risk",
    1440,
  ],
] as const;
for (const [id, title, detail, kind, minutes] of additionalAsks) {
  full.items.push(
    extra(id, title, {
      state: kind === "risk" ? "needs_human" : "awaiting_input",
      doing: { kind: "person", runners: [], since: at(minutes), question: detail },
    }),
  );
  full.questions.push({
    ...full.questions[0]!,
    id: `Q-${id}`,
    itemId: id,
    title: detail,
    askedAt: at(minutes),
    linkAsk: { kind, title: detail, detail, head: "7f65200", link: `/dashboard/issues/${id}` },
  });
}
full.items.push(
  extra("ENG-111", "Publish export completion events", {
    state: "merge_queue",
    pr: { number: 481, url: "https://github.com/acme/platform/pull/481" },
    mergeQueue: { position: 2, total: 2, ahead: "ENG-101", repository: "acme/platform" },
    doing: { kind: "idle", runners: [], since: at(18) },
  }),
  extra("ENG-112", "Add granular audit event scopes", {
    state: "queued",
    blockers: ["ENG-106"],
  }),
);
for (const [number, title, minutes] of [
  [97, "Build the export status view", 120],
  [96, "Show export retried events", 240],
  [95, "Add request tracing to the download endpoint", 1440],
] as const) {
  full.items.push(
    extra(`ENG-${number}`, title, {
      state: "merged",
      pr: { number: 375 + number, url: `https://github.com/acme/platform/pull/${375 + number}` },
      timeline: [event(minutes, "merge_queue", "merged", "merged")],
    }),
  );
}
full.verdicts.push({
  ...full.verdicts[0]!,
  itemId: "ENG-105",
  decision: "running",
  attempt: 1,
  maxAttempts: 3,
});
const origin = () => `http://127.0.0.1:${server.port}/dashboard`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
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
      await expect(page.locator(".ds-group")).toHaveText([
        "Needs you5",
        "In flight3",
        "Merge queue2",
        "Queued3",
        "Recently merged5",
      ]);
      await expect(page.locator("[data-overview-count]")).toHaveText(["5", "3", "2", "3"]);
      await expect(page.locator(".overview-grid")).toHaveCount(18);
      await expect(page.locator("#attention-heading + .ds-row")).toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(page.locator(".overview-home")).toContainText(
        "How long should export download links stay valid?",
      );
      await expect(page.locator(".overview-home")).toContainText("Closeout round 1 of 3");
      await expect(page.locator(".overview-home")).toContainText("#479 · CI 4 of 6 checks");
      await expect(page.locator(".overview-home")).toContainText("#481 · behind ENG-101");
      await expect(page.locator(".overview-home")).toContainText("Blocked by ENG-106");
      await expect(page.locator(".overview-home")).toContainText("Merged #474");
      if (width === 1440) {
        const last = await page.locator(".overview-grid").last().boundingBox();
        expect(last!.y + last!.height).toBeLessThan(868);
        await expect(page.locator(".overview-grid").first()).toHaveCSS("height", "32px");
        await expect(page.locator(".ds-toolbar")).toHaveCSS("height", "44px");
      }
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
    }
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
      byId("ENG-112").state = "merge_queue";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator('[data-overview-count="merge"]')).toHaveText("3");
      await expect(page.locator(".ds-nav-count").filter({ hasText: /^3$/ })).toBeVisible();
      await expect(id()).toHaveText(second!);
      byId("ENG-112").state = "queued";
      await page.keyboard.press("k");
      await expect(id()).toHaveText(first!);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/issues/${first}$`));
      await page.goto(origin());
      await expect(current).toBeVisible();
      await page.keyboard.press("a");
      await expect(page).toHaveURL(/\/questions\/Q-41$/);
      await page.goto(origin());
      await expect(current).toBeVisible();
      await page.keyboard.press("g");
      await page.keyboard.press("i");
      await expect(page).toHaveURL(/\/issues$/);
      await page.goto(origin());
      await expect(current).toBeVisible();
      await page.keyboard.press("g");
      await page.keyboard.press("m");
      await expect(page).toHaveURL(/\/merge-queue$/);
      await page.goto(origin());
      await expect(current).toBeVisible();
      await page.keyboard.press("?");
      await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    }
    await page.close();
  }
  expect(errors).toEqual([]);
  console.log(`Overview checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
