import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
// Workspace → Merging lists the conflict-prone files and what each holds, without per-file controls,
// and an issue the scheduler holds for one shows which item it waits for.
// Usage: bun run build:dashboard && bun --no-env-file scripts/verify-hot-files-ui.ts <screenshot dir>
import { chromium, expect } from "@playwright/test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useMemorySettings } from "../src/config";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
import { handleMergeSettingsRequest } from "../src/settings";
import { handleStatusRequest } from "../src/dashboard";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });
const snapshot = fullStatusFixture();
snapshot.source = "live";
const held = snapshot.items[0]!;
const provider = fixtureProvider(snapshot);
held.state = "queued";
held.blockers = [];
delete held.queue;
held.held = {
  reason: "overlap",
  blockers: ["PAS-785"],
  files: ["src/dashboard/src/live/provider.ts"],
};
const home = mkdtempSync(join(tmpdir(), "paws-hot-files-"));
const settings = useMemorySettings(home, '[merge]\norder = "queue"\nmain_moved = "ci"\n');
const repositoryConfig = createFakeRepositoryConfigReader({
  "acme/platform": "version: 1\nmerge:\n  parallel_files: [src/dashboard/src/server/handler.ts]\n",
});
/** Keys of each PUT /api/settings/merging body the page sent. */
const saves: string[][] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(incoming) {
    const path = new URL(incoming.url).pathname;
    let request = incoming;
    if (path === "/api/settings/merging" && incoming.method === "PUT") {
      const sent = await incoming.json();
      saves.push(Object.keys(sent));
      const { sessionDone: _done, sessionQuietMinutes: _quiet, ...body } = sent;
      request = new Request(incoming, { body: JSON.stringify(body) });
    }
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    return (
      (await handleMergeSettingsRequest(request, {
        home,
        csrfToken: "ui-fixture",
        readRepositoryConfig: repositoryConfig.read,
        hotFiles: async () => [
          {
            repository: "acme/platform",
            path: "src/merge/advance-harness.ts",
            conflicts: 6,
            items: ["PAS-784"],
          },
          {
            repository: "acme/platform",
            path: "src/dashboard/src/live/provider.ts",
            conflicts: 4,
            items: ["PAS-785", "PAS-761"],
          },
          {
            repository: "acme/platform",
            path: "src/dashboard/src/server/handler.ts",
            conflicts: 3,
            items: ["PAS-763"],
          },
          {
            repository: "acme/platform",
            path: "src/db/drizzle-pg/meta/_journal.json",
            conflicts: 2,
            items: ["PAS-771"],
          },
          ...Array.from({ length: 8 }, (_, index) => ({
            repository: "acme/platform",
            path: `packages/very-long-package-name-${index}/src/deeply/nested/directory/structure/with/a/long-file-name.ts`,
            conflicts: 1,
            items: ["PAS-770"],
          })),
        ],
        overlapHolds: async () => [
          {
            held: "PAS-790",
            holder: "PAS-785",
            repository: "acme/platform",
            files: ["src/dashboard/src/live/provider.ts"],
          },
        ],
      })) ??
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
  for (const width of [1440, 390, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: "light" });
    const merging = `http://127.0.0.1:${server.port}/dashboard/workspace/merging`;
    /** Opens the Conflict-prone files fold and returns its section. */
    const open = async () => {
      const group = page.locator("#merge-hot-files-group");
      await expect(group.locator("> summary")).toContainText("Conflict-prone files");
      if ((await group.getAttribute("open")) === null) await group.locator("> summary").click();
      const section = page.locator("#merge-hot-files");
      await expect(section).toBeVisible();
      return { group, section };
    };
    await page.goto(merging);
    await expect(page.locator("#merge-repository-settings")).toHaveText(
      "Repository merge settings live in merge: in each repository's .agents/paws.yaml.",
    );
    const { group, section } = await open();
    await expect(section).toContainText("src/dashboard/src/live/provider.ts");
    await expect(section).toContainText("4 conflicts in 7 days");
    await expect(section.locator("li").first()).toContainText(
      "Holding PAS-790 until PAS-785 merges",
    );
    await expect(section.getByText("Show all 12")).toBeVisible();
    await section.getByText("Show all 12").click();
    // Which files run in parallel is a repository setting now: no per-file hold control.
    await expect(section.locator("textarea, select")).toHaveCount(0);
    await expect(section.locator('input[type="checkbox"]')).toHaveCount(1);
    await expect(section.locator("li")).toHaveCount(12);
    const handler = section.locator("li", { hasText: "src/dashboard/src/server/handler.ts" });
    await expect(handler).toContainText("Not held");
    const journal = section.locator("li", { hasText: "src/db/drizzle-pg/meta/_journal.json" });
    await expect(journal).toContainText("Migrations made side by side need a manual rebase");
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await section.scrollIntoViewIfNeeded();
    await section.screenshot({ path: join(directory, `hot-files-${width}.png`) });
    const holdAll = section.getByLabel("Hold work that changes conflict-prone files");
    await expect(holdAll).toBeChecked();
    await holdAll.uncheck();
    await expect(group.locator("> summary")).toContainText("not held");
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await section.screenshot({ path: join(directory, `hot-files-off-${width}.png`) });

    const save = async (hold: boolean, after: string, days: string) => {
      await page.goto(merging);
      const { section: fresh } = await open();
      await fresh.getByLabel("Hold work that changes conflict-prone files").setChecked(hold);
      await fresh.getByLabel("Conflicts before a file holds work").fill(after);
      await fresh.getByLabel("Counted over the last (days)").fill(days);
      saves.length = 0;
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Merging settings saved.")).toBeVisible();
      expect(saves).toHaveLength(1);
      for (const key of ["repositories", "parallelFiles", "highRiskPaths", "ignoredComments"])
        expect(saves[0]).not.toContain(key);
      expect(saves[0]).toContain("overlapHold");
      const { section: saved } = await open();
      await expect(saved).toContainText(`in the last ${days} days`);
      await expect(saved.getByLabel("Conflicts before a file holds work")).toHaveValue(after);
      await expect(saved.getByLabel("Hold work that changes conflict-prone files")).toBeChecked({
        checked: hold,
      });
    };
    await save(false, "3", "14");
    await expect(page.locator("#merge-hot-files")).toContainText("4 conflicts in 14 days");
    await save(true, "2", "7");

    await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/${held.id}`);
    await expect(
      page.getByText("Held: waiting for PAS-785 to merge (both change provider.ts)").first(),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.screenshot({ path: join(directory, `issue-held-${width}.png`) });
    await page.close();
  }
  expect(errors).toEqual([]);
  console.log(`Hot-file checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
  settings.release();
}
