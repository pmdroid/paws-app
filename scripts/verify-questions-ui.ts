import { chromium, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
import { handleStatusRequest } from "../src/dashboard";
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const snapshot = fullStatusFixture();
const requests: string[] = [];
const held = new Map<string, Promise<void>>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/auth/session") return localSessionResponse("ui-fixture");
    if (/^\/api\/(status|issues|questions)/.test(url.pathname)) requests.push(url.pathname);
    await held.get(url.pathname);
    return (
      (await handleStatusRequest(request, {
        provider: fixtureProvider(snapshot),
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
const base = `http://127.0.0.1:${server.port}/dashboard`;
const errors: string[] = [];
const observations: Record<string, unknown> = {};

async function visit(page: Page, path: string, target: string): Promise<string[]> {
  requests.length = 0;
  await page.goto(`${base}${path}`);
  await expect(page).toHaveURL(base + target);
  return [...requests];
}

async function follow(page: Page, path: string): Promise<void> {
  await page.evaluate((href) => {
    const link = document.createElement("a");
    link.href = href;
    document.querySelector("#page-content")!.append(link);
    link.click();
  }, `${base}${path}`);
}

try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: "light" });

    const list = await visit(page, "/questions", "/issues");
    await expect(page.locator("#content h1").first()).toHaveText("Issues");
    await expect(page.locator('a[href="/dashboard/questions"]')).toHaveCount(0);
    expect(list).not.toContain("/api/questions");
    await page.screenshot({ path: join(directory, `issues-${width}.png`) });

    const target = "/issues/ENG-103#issue-questions";
    const selected = await visit(page, "/questions/Q-41", target);
    const card = page.locator("#issue-questions #question-Q-41");
    await expect(card).toBeVisible();
    await expect(card.getByRole("link", { name: "Answer in Linear" })).toHaveAttribute(
      "href",
      "https://linear.app/acme/issue/ENG-103",
    );
    expect(selected).toContain("/api/questions/Q-41");
    expect(selected).not.toContain("/api/questions");
    await page.screenshot({ path: join(directory, `inline-question-${width}.png`) });

    let release = () => {};
    held.set("/api/questions/Q-40", new Promise<void>((resolve) => (release = resolve)));
    const waiting = page.waitForRequest("**/api/questions/Q-40");
    const response = page.waitForResponse("**/api/questions/Q-40");
    try {
      await follow(page, "/questions/Q-40");
      await waiting;
      await follow(page, "/questions/Q-41");
      await expect(page).toHaveURL(base + target);
      await expect(card).toBeVisible();
    } finally {
      release();
      held.clear();
    }
    await response;
    await expect(page).toHaveURL(base + target);
    await expect(card).toBeVisible();

    await visit(page, "/questions/Q-404", "/issues");
    await expect(page.locator("#content h1").first()).toHaveText("Issues");
    observations[`width-${width}`] = { list, selected, lateResponseIgnored: true };
    await page.close();
  }
  expect(errors).toEqual([]);
  writeFileSync(join(directory, "observations.json"), `${JSON.stringify(observations, null, 2)}\n`);
  console.log(`Question links verified. Screenshots in ${directory}`);
} finally {
  await browser.close();
  await server.stop(true);
}
