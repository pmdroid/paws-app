import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { showIssueView } from "../test/dashboard-screens/screen";
import { handleStatusRequest } from "../src/dashboard";
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const snapshot = fullStatusFixture();
snapshot.source = "live";
const question = snapshot.questions[0]!;
const title = "Review rounds ran out on 4b317d5.";
const detail =
  'The independent review failed 4 rounds and 3 findings are still open. The class of bug that keeps coming back is "unchecked null" (2 of 3 open findings). Rethink the approach, keep going, or stop.';
snapshot.questions = [
  {
    ...question,
    id: "Q-60",
    itemId: "ENG-103",
    runId: null,
    title,
    body: detail,
    context: "",
    options: [],
    recommendedOption: null,
    answerable: false,
    linkAsk: {
      kind: "rounds",
      head: "4b317d5bb2",
      title,
      detail,
      link: "https://paws.example/dashboard/issues/ENG-103#review-rounds",
      rounds: {
        rounds: [
          { head: "7f65200aa1", findings: 5 },
          { head: "1c2d3e4ff0", findings: 4 },
          { head: "9a8b7c6dd4", findings: 3 },
          { head: "4b317d5bb2", findings: 3, lines: 117, files: 6 },
        ],
        open: [
          { severity: "P1", location: "src/delivery/signed-url.ts:42", bugClass: "unchecked null" },
          { severity: "P1", location: "src/delivery/signed-url.ts:88", bugClass: "unchecked null" },
          {
            severity: "P2",
            location: "src/delivery/cache.ts:17",
            bugClass: "unclassified",
            sentence: "Wait until the cache entry exists.",
          },
        ],
        bugClass: "unchecked null",
        limit: 4,
      },
    },
  },
];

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
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });
      const sent: unknown[] = [];
      await page.route("**/api/link-asks", (route) => {
        sent.push(route.request().postDataJSON());
        return route.fulfill({ json: {} });
      });
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/`);
      const answer = page.getByRole("link", { name: "Answer question: ENG-103" });
      await expect(answer).toBeVisible();
      await expect(
        page.getByText("4 review rounds failed · 3 open findings", { exact: true }),
      ).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.screenshot({
        path: join(directory, `rounds-needs-you-${scheme}-${width}.png`),
        fullPage: true,
      });
      await answer.click();
      await expect(page).toHaveURL(/\/dashboard\/issues\/ENG-103#review-rounds$/);
      await showIssueView(page, scheme === "light" ? "simple" : "detailed");
      const card = page.locator("#review-rounds");
      await expect(card.getByRole("heading", { name: "How should I continue?" })).toBeVisible();
      for (const name of ["Rethink approach", "Allow 4 more rounds", "Stop"])
        await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
      await card.getByRole("button", { name: "4 review rounds" }).click();
      const history = page.getByRole("dialog", { name: "Review rounds" });
      await expect(history.getByText("Round 4")).toBeVisible();
      await expect(history.getByText("117 lines across 6 files · 3 findings")).toBeVisible();
      await history.getByRole("button", { name: "View 3 findings" }).click();
      const findings = page.getByRole("dialog", { name: "Open findings" });
      await page.screenshot({ path: join(directory, `rounds-findings-${scheme}-${width}.png`) });
      await findings.getByRole("button", { name: /P2/ }).click();
      await expect(findings.locator("[data-finding]:visible")).toHaveCount(1);
      await expect(findings.getByText("Wait until the cache entry exists.")).toBeVisible();
      await page.keyboard.press("Escape");
      await card.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(card.getByText("Stop this run?")).toBeVisible();
      await card.getByRole("button", { name: "Cancel" }).click();
      await card.getByRole("button", { name: "Rethink approach" }).click();
      await card.getByLabel("New approach").fill("Check the cache first.");
      await showIssueView(page, scheme === "light" ? "detailed" : "simple");
      await expect(card.getByLabel("New approach")).toHaveValue("Check the cache first.");
      await showIssueView(page, scheme === "light" ? "simple" : "detailed");
      await card.getByRole("button", { name: "Cancel" }).click();
      expect(sent).toEqual([]);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: join(directory, `rounds-card-${scheme}-${width}.png`),
        fullPage: true,
      });
      const rethink = width === 1440;
      const stop = !rethink && scheme === "dark";
      if (rethink) {
        await card.getByRole("button", { name: "Rethink approach" }).click();
        await expect(card.getByLabel("New approach")).toHaveValue("");
        await card.getByLabel("New approach").fill("Check the cache first.");
      }
      if (stop) await card.getByRole("button", { name: "Stop", exact: true }).click();
      const submit = rethink ? "Restart with findings" : stop ? "Stop run" : "Allow 4 more rounds";
      await card.getByRole("button", { name: submit }).click();
      await expect
        .poll(() => sent)
        .toEqual([
          {
            questionId: "Q-60",
            decision: rethink ? "rethink" : stop ? "stop" : "continue",
            note: rethink ? "Check the cache first." : "",
          },
        ]);
      await page.close();
    }
  expect(errors).toEqual([]);
  console.log(`Review rounds checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
