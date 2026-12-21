import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
// The issue page with its pending questions and limit decisions inline: two agent questions with
// choices and free text, a turn and spend limit, and review rounds that recommend a split, at
// 1440 and 390 px in light and dark themes, against the real status handler.
// Usage: bun run build:dashboard && bun --no-env-file scripts/verify-issue-questions-ui.ts <screenshot dir>
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const snapshot = fullStatusFixture();
snapshot.source = "live";
const question = snapshot.questions[0]!;
const base = { ...question, itemId: "ENG-103", runId: null, context: "", answerable: false };
snapshot.questions = [
  {
    ...base,
    id: "Q-70",
    title: "Which export format should the download use?",
    body: "The issue names CSV and JSON, and the API returns both.",
    options: ["CSV", "JSON"],
    recommendedOption: 0,
    answerable: true,
  },
  {
    ...base,
    id: "Q-71",
    title: "Should the link also expire when the person signs out?",
    body: "Signing out does not revoke presigned URLs today.",
    options: [],
    recommendedOption: null,
    answerable: true,
  },
  {
    ...base,
    id: "Q-72",
    title: "This item reached its agent turn limit and spend budget.",
    body: "",
    options: [],
    recommendedOption: null,
    linkAsk: {
      kind: "spend",
      head: "",
      title: "This item reached its agent turn limit and spend budget.",
      detail: "It had 41 agent turns; the limit is 40. Agent spend so far is $61.50 across 2 runs.",
      link: "",
      spend: {
        ...{ spentUsd: 61.5, budgetUsd: 60, stepUsd: 60, runs: 2, split: true },
        turns: { count: 41, limit: 40, step: 10 },
      },
      decisions: ["continue", "split", "stop"],
    },
  },
  {
    ...base,
    id: "Q-73",
    title: "Review rounds ran out on 4b317d5.",
    body: "",
    options: [],
    recommendedOption: null,
    linkAsk: {
      kind: "rounds",
      head: "4b317d5bb2",
      title: "Review rounds ran out on 4b317d5.",
      detail: "The independent review failed 3 rounds and 2 findings are still open.",
      link: "https://paws.example/dashboard/issues/ENG-103#review-rounds",
      rounds: {
        rounds: [
          { head: "7f65200aa1", findings: 4 },
          { head: "1c2d3e4ff0", findings: 3 },
          { head: "4b317d5bb2", findings: 2 },
        ],
        open: [
          { severity: "P1", location: "src/delivery/signed-url.ts:42", bugClass: "unchecked null" },
          { severity: "P2", location: "src/delivery/cache.ts:17", bugClass: "unchecked null" },
        ],
        bugClass: "unchecked null",
        limit: 3,
        split: true,
        recommendSplit: "The open findings sit in two modules that change separately.",
      },
      decisions: ["rethink", "continue", "split", "stop"],
    },
  },
];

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
const errors: string[] = [];
try {
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-103`);
      const questions = page.locator("#issue-questions");
      await expect(questions.getByText("Question 1 of 2")).toBeVisible();
      await expect(questions.getByRole("button", { name: /CSV/ })).toBeVisible();
      const limits = page.locator("#spend-budget");
      await expect(
        limits.getByRole("heading", { name: "Agent turn limit and spend budget" }),
      ).toBeVisible();
      await expect(
        limits.getByRole("button", { name: "Keep going (+$60, +10 turns)" }),
      ).toBeVisible();
      const rounds = page.locator("#review-rounds");
      await expect(rounds.getByText("Recommended: split.")).toBeVisible();
      await expect(rounds.getByRole("button", { name: "Split the issue" })).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: join(directory, `issue-questions-${scheme}-${width}.png`),
        fullPage: true,
      });
      await page.close();
    }
  expect(errors).toEqual([]);
  console.log(`Issue question checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
