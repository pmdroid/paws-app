import { fixtureProvider, fullStatusFixture, issueResource } from "../src/dashboard/test/fixtures";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import type { IssueDetailResponse, StatusItemRisk } from "../src/dashboard/src/contract";
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const HEAD = "7f65200".padEnd(40, "a");
const full = fullStatusFixture();
const RISKS: Record<string, StatusItemRisk> = {
  "ENG-101": {
    tier: "high",
    head: HEAD,
    base: "b".repeat(40),
    classifiedAt: "2026-10-27T01:00:00.000Z",
    paths: [
      { path: ".agents/paws.yaml", lists: ["built-in", "rule-files"] },
      {
        path: ".rulecheck/rules/session-token-rotation/no-secret-in-a-log.yaml",
        lists: ["built-in"],
      },
    ],
    securityReview: { state: "passed", detail: null, head: HEAD },
  },
  "ENG-102": {
    tier: "normal",
    head: HEAD,
    base: "b".repeat(40),
    classifiedAt: "2026-10-27T01:00:00.000Z",
    paths: [],
    securityReview: {
      state: "skipped",
      detail: "no changed path matches",
      code: "no_path_matches",
      head: HEAD,
    },
  },
};
const detail = (id: string): IssueDetailResponse | null =>
  full.items.some((item) => item.id === id)
    ? { ...issueResource(full, id), risk: RISKS[id] ?? null }
    : null;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return localSessionResponse("ui-fixture");
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    return (
      (await handleStatusRequest(request, {
        provider: { ...fixtureProvider(full), issue: detail },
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
const fits = (page: import("@playwright/test").Page) =>
  expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
try {
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });

      await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-101`);
      const card = page.locator("#risk-tier");
      await page.getByRole("button", { name: "Risk: high" }).click();
      await expect(card.getByRole("heading", { name: "Risk" })).toBeVisible();
      await expect(card).toContainText("High");
      await expect(card).toContainText("changes 2 high-risk paths");
      await expect(card).toContainText(
        "Matched by Paws built-in globs and the choice of who approves Paws' rule files",
      );
      await expect(card).toContainText("Security review ran: passed.");
      await fits(page);
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: join(directory, `risk-high-${scheme}-${width}.png`) });

      await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-102`);
      await page.getByRole("button", { name: "Risk: normal" }).click();
      await expect(card).toContainText("Normal");
      await expect(card).toContainText("Security review skipped: no high-risk path.");
      await fits(page);
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: join(directory, `risk-normal-${scheme}-${width}.png`) });

      await page.close();
    }
  expect(errors).toEqual([]);
  console.log(`Risk checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
