import {
  fixtureProvider,
  fullStatusFixture,
  withRuleResults,
} from "../src/dashboard/test/fixtures";
// Verify the redesigned issue detail against the real dashboard using fake status data.
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const full = withRuleResults(fullStatusFixture());
full.source = "live";
const item = full.items.find((entry) => entry.id === "ENG-101")!;
item.mergeQueue = { position: 1, total: 3, repository: "acme/platform", ahead: null };
item.stateTimes = {
  since: "2026-10-09T19:10:00.000Z",
  until: full.generatedAt,
  current: "merge_queue",
  states: [
    { state: "running", ms: 6_720_000 },
    { state: "verifying", ms: 1_860_000 },
    { state: "merge_queue", ms: 660_000 },
  ],
};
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

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const address = `http://127.0.0.1:${server.port}/dashboard/issues`;
  await page.route("**/api/execution-controls?*", (route) => {
    const running = new URL(route.request().url()).searchParams.get("itemId") === "ENG-102";
    return route.fulfill({ json: { available: running, actions: running ? ["pause"] : [] } });
  });
  await page.goto(`${address}/ENG-101`);
  await expect(page.getByRole("heading", { name: "Export job worker", exact: true })).toBeVisible();
  await expect(page.locator(".issue-blocking")).toHaveCount(0);
  await expect(page.locator(".issue-rail")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, "pas-3125-merge-queue.png") });
  await page.locator("[data-issue-key]").evaluateAll((links) => {
    for (const link of links)
      link.addEventListener("click", (event) => {
        event.preventDefault();
        link.setAttribute("data-activated", "");
      });
  });
  for (const key of ["o", "p"]) {
    await page.keyboard.press(key);
    await expect(page.locator(`[data-issue-key="${key}"]`)).toHaveAttribute("data-activated", "");
  }
  await page.goto(`${address}/ENG-102`);
  await expect(page.locator("#execution-controls button").first()).toBeVisible();
  await page.keyboard.press("e");
  await expect(page.locator("#execution-controls button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(address);
  await page.goto(`${address}/ENG-101`);
  await expect(page.locator(".issue-title")).toHaveText("Export job worker");
  await page.keyboard.press("]");
  await expect(page).not.toHaveURL(`${address}/ENG-101`);
  await page.keyboard.press("[");
  await expect(page).toHaveURL(`${address}/ENG-101`);
  await page.goto(`${address}/ENG-100`);
  await expect(page.locator(".issue-blocking")).toHaveCount(1);
  await expect(page.locator(".issue-blocking")).toContainText("Closeout exhausted");
  await page.screenshot({ path: join(directory, "pas-3125-exhausted.png") });
  const details = page.getByRole("button", { name: "Verification details" });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-action="toggle-check"]').first()).toBeVisible();
  await page.getByRole("button", { name: /^Every event/ }).click();
  await expect(page.locator(".history-section [data-log]")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${address}/ENG-101`);
  await expect(page.locator(".issue-rail")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
  await page.screenshot({ path: join(directory, "pas-3125-mobile.png") });
  expect(errors).toEqual([]);
  console.log(`Issue detail layout, disclosures and shortcuts passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
