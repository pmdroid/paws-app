import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
// A split parent waiting for its sub-issues: one merged, one blocked on a question, one blocked on
// a dependency, the child question answered inline, at 1440 and 390 px in light and dark themes,
// against the real status handler. Reply requests are recorded, not sent anywhere.
// Usage: bun run build:dashboard && bun --no-env-file scripts/verify-issue-split-progress-ui.ts <screenshot dir>
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import type { IssueDetailResponse, StatusSplit } from "../src/dashboard/src/contract";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const snapshot = fullStatusFixture();
snapshot.source = "live";
const asked = snapshot.questions[0]!;
const childQuestion = {
  ...asked,
  id: "Q-81",
  itemId: "ENG-101",
  runId: null,
  title: "Should the reader keep the old cache format?",
  body: "Two callers still read the old format.",
  context: "",
  options: ["Keep it", "Drop it"],
  recommendedOption: 0,
  answerable: true,
};
const part = (title: string, waitsFor: number[] = []) => ({
  title,
  acceptance: [`${title} has a test.`],
  waitsFor,
});
const split: StatusSplit = {
  id: "split-ui",
  status: "approved",
  questionId: null,
  stale: false,
  revision: 1,
  proposedAt: "2026-12-21T10:00:00.000Z",
  filedAt: "2026-12-21T10:05:00.000Z",
  closedAt: null,
  drafts: [part("Move the reader"), part("Move the cache"), part("Move the writer", [1])],
  children: [
    {
      position: 0,
      identifier: "ENG-100",
      url: null,
      merged: true,
      path: "/dashboard/issues/ENG-100",
      state: "merged",
      questions: [],
    },
    {
      position: 1,
      identifier: "ENG-101",
      url: null,
      merged: false,
      path: "/dashboard/issues/ENG-101",
      state: "awaiting_input",
      questions: [childQuestion],
    },
    {
      position: 2,
      identifier: "ENG-104",
      url: null,
      merged: false,
      path: "/dashboard/issues/ENG-104",
      state: "queued",
      questions: [],
    },
  ],
};
const provider = fixtureProvider(snapshot);
const replies: unknown[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    if (path === "/api/questions/answer" && request.method === "POST") {
      replies.push(await request.json());
      return Response.json({ ok: true });
    }
    return (
      (await handleStatusRequest(request, {
        provider: {
          ...provider,
          issue(id: string): IssueDetailResponse | null {
            const detail = provider.issue(id);
            if (detail === null || id !== "ENG-102") return detail;
            return { ...detail, issue: { ...detail.issue, state: "completed" }, split };
          },
        },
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
try {
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-102`);
      const card = page.locator("#issue-split");
      await expect(page.getByText("Waiting for sub-issues").first()).toBeVisible();
      await expect(card.getByText(/1 of 3 merged/)).toBeVisible();
      await expect(card.getByText("Blocked until ENG-101 merges")).toBeVisible();
      const ask = card.locator('[data-split-question-child="ENG-101"]');
      await expect(ask.getByText("Should the reader keep the old cache format?")).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: join(directory, `issue-split-progress-${scheme}-${width}.png`),
        fullPage: true,
      });
      await page.close();
    }
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-102`);
  const ask = page.locator('[data-split-question-child="ENG-101"]');
  await ask.locator("textarea").fill("Keep it for one release");
  await ask.getByRole("button", { name: "Answer" }).click();
  await expect.poll(() => replies.length).toBe(1);
  expect(replies[0]).toEqual({ questionId: "Q-81", answer: "Keep it for one release" });
  await page.close();
  expect(errors).toEqual([]);
  console.log(`Split progress checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
