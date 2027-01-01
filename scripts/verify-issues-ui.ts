import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
import screens from "../test/dashboard-screens/issue-browser";
import {
  WORK_ARCHIVE_PATH,
  type IssueListResponse,
  type IssueDetailResponse,
} from "../src/dashboard/src/contract";

const out = process.argv[2];
if (!out) throw new Error("Provide an output directory");
mkdirSync(out, { recursive: true });
const api: Record<string, unknown> = structuredClone(screens[0]!.api);
const list = api["/api/issues"] as IssueListResponse;
const detail = api["/api/issues/PAW-284"] as IssueDetailResponse;
const provider = fixtureProvider(fullStatusFixture());
const changes: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && api[path]) return Response.json(api[path]);
    if (req.method === "GET" && path.startsWith("/api/issues/")) {
      const row = list.issues.find((item) => path === "/api/issues/" + item.id);
      if (row)
        return Response.json({
          ...detail,
          issue: { ...detail.issue, ...row, workItemId: row.id },
          questions: [],
        });
    }
    if (req.method === "PUT" && path === WORK_ARCHIVE_PATH) {
      const body = (await req.json()) as { itemId: string; version: number; archived: boolean };
      changes.push(body);
      const item = list.issues.find((i) => i.id === body.itemId && i.version === body.version);
      if (!item) return Response.json({ stale: true }, { status: 409 });
      item.version = body.version + 1;
      if (body.archived) item.archivedAt = list.generatedAt;
      else delete item.archivedAt;
      return Response.json({ ok: true });
    }
    if (
      req.method === "POST" &&
      ["/api/questions/answer", "/api/execution-controls"].includes(path)
    ) {
      changes.push(await req.json());
      return Response.json({ ok: true });
    }
    return (
      (await handleStatusRequest(req, { provider, csrfToken: "test-only" })) ??
      new Response(null, { status: 404 })
    );
  },
});
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
});
try {
  for (const width of [1440, 390, 1024, 1920]) {
    const page = await browser.newPage({
      viewport: {
        width,
        height: width === 390 ? 844 : width === 1920 ? 1080 : width === 1024 ? 768 : 900,
      },
    });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.log(e.message);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) errors.push(response.status() + " " + response.url());
    });
    const root = "http://127.0.0.1:" + server.port + "/dashboard/issues";
    await page.goto(root + "?view=list");
    try {
      const rows = page.locator(".il-row");
      const pick = (key: string) => page.locator("#row-" + key + " .il-grid").click();
      const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
      const tab = (name: string) =>
        page.locator(".ov-tabs button").filter({ hasText: name }).click();
      await expect(rows).toHaveCount(12);
      if (width > 980) await expect(page.locator(".issue-ask")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      if (width > 980) {
        const facts = page.locator(".issue-inspector dl");
        const question = page.locator(".issue-ask");
        const a = (await facts.boundingBox())!;
        const b = (await question.boundingBox())!;
        const gap = a.y - b.y - b.height;
        expect(gap).toBeCloseTo(20, 0);
      }
      await page.screenshot({ path: join(out, "issues-" + width + ".png") });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      if (width < 981) await pick("PAW-284");
      await expect(page.locator(".issue-ask")).toContainText("multiple matches");
      if (width < 981) await page.keyboard.press("Escape");
      else {
        await click("Hide preview");
        await expect(page.locator(".issue-inspector")).toHaveCount(0);
        await click("Show preview");
      }
      if (width === 1440) {
        await click("Use as new work");
        await expect(page.locator('#new-work [name="title"]')).toHaveValue(detail.issue.title);
        await expect(page.locator('#new-work [name="repository"]')).toHaveValue("pmdroid/paws-app");
        await page.keyboard.press("Escape");
      }
      await pick("PAW-281");
      await expect(page.locator(".issue-ask")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
      if (width < 981) await page.keyboard.press("Escape");
      await tab("Backlog");
      await expect(rows).toHaveCount(2);
      await tab("All");
      await click("Filter issues");
      await page
        .getByRole("combobox", { name: "Repository", exact: true })
        .selectOption("pmdroid/rulecheck");
      await click("Done");
      await expect(rows).toHaveCount(4);
      await page.locator(".il-filters button").click();
      await click("List display");
      await page.getByLabel("Group by").selectOption("None");
      await page.getByLabel("Sort by").selectOption("Title");
      await click("Done");
      await expect(page.locator(".il-group")).toHaveCount(0);
      const search = page.getByRole("searchbox", { name: "Search issues" });
      await search.fill("PAW-284");
      await expect(rows).toHaveCount(1);
      await search.fill("");
      if (width === 1440) {
        await tab("Finished");
        await page.getByLabel("Select PAW-277").check();
        await click("Archive selected");
        await expect(rows).toHaveCount(2);
        await click("Undo");
        await expect(rows).toHaveCount(3);
        await tab("All");
        await pick("PAW-281");
        await click("Resume");
        await expect.poll(() => changes.length).toBe(3);
        expect(changes.at(-1)).toMatchObject({ action: "resume", itemId: "PAW-281", version: 1 });
        await pick("PAW-284");
        await page.getByRole("radio", { name: "Other…" }).check();
        await page
          .getByRole("textbox", { name: "Your answer" })
          .fill("Only when the selection matches");
        await click("Submit answer");
        await expect.poll(() => changes.length).toBe(4);
        expect(changes.at(-1)).toEqual({
          questionId: "Q-match",
          answer: "Only when the selection matches",
        });
        await click("Open issue");
        await expect(page.locator(".issue-layout")).toBeVisible();
      }
      expect(errors).toEqual([]);
      console.log("Passed at " + width);
    } catch (error) {
      console.log((await page.locator("body").innerText()).slice(0, 530));
      await page.screenshot({ path: join(out, "error.png") });
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.stop(true);
}
