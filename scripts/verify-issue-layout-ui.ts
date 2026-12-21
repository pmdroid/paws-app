import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import type { StatusItem } from "../src/dashboard/src/contract";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });
const snapshot = fullStatusFixture();
snapshot.source = "live";
const base = snapshot.items.find((item) => item.id === "ENG-102")!;
const baseRun = snapshot.runs.find((run) => run.itemId === base.id)!;

function copy(id: string, change: (item: StatusItem) => void, runState?: string): void {
  const item = structuredClone(base);
  item.id = id;
  item.runId = `r-${id}`;
  change(item);
  snapshot.items.push(item);
  if (runState)
    snapshot.runs.push({
      ...structuredClone(baseRun),
      id: `r-${id}`,
      itemId: id,
      state: runState as typeof baseRun.state,
    });
}
copy(
  "ENG-201",
  (item) => void (item.doing = { kind: "paused", runners: [], since: null }),
  "paused",
);
copy("ENG-202", (item) => void (item.state = "stopped"));
copy(
  "ENG-203",
  (item) =>
    void (item.currentPhase = {
      code: "unknown",
      kind: "unknown",
      text: "No report",
      since: null,
      lastSignalAt: "2026-10-09T21:40:00.000Z",
    }),
  "running",
);
copy("ENG-204", (item) => {
  item.state = "completed";
  item.links = [];
});

const scenarios: [id: string, name: string, kind: string, text: string][] = [
  ["ENG-102", "working", "working", "Working"],
  ["ENG-201", "paused", "paused", "Paused."],
  ["ENG-202", "stopped", "stopped", "Stopped."],
  ["ENG-203", "unavailable", "unavailable", "Status unavailable."],
  ["ENG-204", "completed", "done", "No action needed."],
  ["ENG-100", "decision", "decision", "Needs your decision"],
];

const provider = fixtureProvider(snapshot);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    return (
      (await handleStatusRequest(request, { provider, csrfToken: "ui-fixture" })) ??
      new Response(null, { status: 404 })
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
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript((value) => localStorage.setItem("paws.appearance", value), theme);
      for (const [id, name, kind, text] of scenarios) {
        await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/${id}`);
        const layout = page.locator(".issue-layout");
        await expect(layout).toHaveAttribute("data-issue-status", kind);
        await expect(layout).toContainText(text);
        await expect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          .toBe(true);
        const rail = await page.locator(".issue-layout > .issue-rail").boundingBox();
        const main = await page.locator(".issue-layout > .issue-document").boundingBox();
        if (!rail || !main) throw new Error(`${id}: layout regions missing`);
        if (width === 390 && rail.y < main.y + main.height - 1)
          throw new Error(`${id}: rail does not stack below the content at 390 px`);
        if (width === 1440 && rail.x < main.x + main.width - 1)
          throw new Error(`${id}: rail is not beside the content on desktop`);
        await page.screenshot({ path: join(directory, `issue-${name}-${width}-${theme}.png`) });
      }
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-101`);
      await page.locator("#issue-view-detailed").click();
      await expect(page.locator(".issue-layout")).toHaveAttribute("data-issue-view", "detailed");
      await page.locator("#issue-view-detailed").focus();
      await page.screenshot({ path: join(directory, `issue-detailed-${width}-${theme}.png`) });
      await page.reload();
      await expect(page.locator(".issue-layout")).toHaveAttribute("data-issue-view", "detailed");
      await page.locator("#issue-view-simple").click();
      await expect(page.locator(".issue-layout")).toHaveAttribute("data-issue-view", "simple");
      await expect(page.locator("#issue-view-simple")).toBeFocused();
      await page.close();
    }
  }
  const prototype = await (
    await fetch(`http://127.0.0.1:${server.port}/dashboard/issues/ENG-102`)
  ).text();
  if (/scenario/i.test(prototype)) throw new Error("A prototype scenario switcher shipped");
  expect(errors).toEqual([]);
  console.log(`Issue layout passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
