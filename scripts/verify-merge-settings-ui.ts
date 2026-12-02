import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
// Settings → Merging against the real settings handler and in-memory settings, and a run
// page whose pull request waits in the GitHub merge queue.
// Usage: bun run build:dashboard && bun --no-env-file scripts/verify-merge-settings-ui.ts <screenshot dir>
import { chromium, expect } from "@playwright/test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, readMergeSettings, useSettingsStore } from "../src/config";
import { readConfigText, sectionSettings, seedSettings } from "../test/saved-settings";
import { handleMergeSettingsRequest } from "../src/settings";
import { handleStatusRequest } from "../src/dashboard";
import { openPawsStore } from "../src/db";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });
const PAWS = "843abf82-7a05-4340-b47b-2c81fe6e6e16";
const snapshot = fullStatusFixture();
snapshot.source = "live";
const queuedRun = snapshot.runs.find((run) => run.id === "r-102")!;
const queuedItem = snapshot.items.find((item) => item.id === queuedRun.itemId)!;
queuedItem.state = "merge_queue";
queuedItem.githubQueue = {
  position: 2,
  state: "AWAITING_CHECKS",
  line: "Second in the acme/platform GitHub merge queue, waiting for checks.",
};
const audits: string[] = [];
const { store, close } = await openPawsStore({
  url: null,
  pgliteDir: mkdtempSync(join(tmpdir(), "paws-merging-db-")),
});
/** Configured repositories whose main has a GitHub merge queue. */
let githubQueues = ["acme/platform"];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    if (path === "/api/settings/agents") return Response.json({ merge: { ciFixAttempts: 3 } });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    return (
      (await handleMergeSettingsRequest(request, {
        home,
        csrfToken: "ui-fixture",
        store,
        audit: async (_action, subject) => {
          audits.push(subject);
        },
        upToDateRules: async () => ["acme/platform"],
        repos: ["acme/platform"],
        riskGate: { on: true },
        highRiskFile: async () => ({
          commit: "c5dbeb1" + "0".repeat(33),
          paths: ["src/auth/**", "src/credentials/**"],
        }),
        hotFiles: async () => [],
        githubQueues: async () => githubQueues,
      })) ??
      (await handleStatusRequest(request, {
        provider: fixtureProvider(snapshot),
        csrfToken: "ui-fixture",
      })) ??
      new Response(null, { status: 404 })
    );
  },
});
const home = mkdtempSync(join(tmpdir(), "paws-merging-"));
const settings = await useSettingsStore(home, sectionSettings(store));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
});
const errors: string[] = [];
try {
  for (const width of [1440, 390]) {
    githubQueues = ["acme/platform"];
    await seedSettings(
      store,
      `[merge]\norder = "queue"\nmain_moved = "ci"\nparallel = 2\n\n[merge.projects."${PAWS}"]\norder = "github-queue"\n\n[[merge.rules]]\nlabel = "Bug"\nmain_moved = "closeout"\n\n[merge.repositories."acme/platform"]\npackages = ["apps/*", "packages/*"]\nhigh_risk_paths = ["src/db/**", "deploy/**"]\n`,
    );
    await settings.refresh();
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`http://127.0.0.1:${server.port}/dashboard/workspace/merging`);
    const order = page.locator("#default-order");
    const main = page.locator("#default-main");
    const save = page.locator("#merge-save");
    const discard = page.locator("#merge-discard");
    await expect(page.locator("#merge-settings-form")).toContainText("Used by every project.");
    await expect(order).toBeVisible();
    await expect(page.locator("#risk-file-0")).toHaveAttribute("readonly", "");
    await expect(page.locator("#risk-file-0")).toHaveValue("src/auth/**\nsrc/credentials/**");
    const controls = page.locator("#default-order, #default-main, #merge-parallel");
    const measure = () =>
      controls.evaluateAll((selects) =>
        selects.map((element) => {
          const select = element as HTMLSelectElement;
          const style = getComputedStyle(select);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const textWidth = Math.max(
            ...Array.from(select.options, (option) => context.measureText(option.text).width),
          );
          const available =
            select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return {
            controlWidth: select.getBoundingClientRect().width,
            fits: textWidth <= available,
          };
        }),
      );
    const sizes = await measure();
    expect(sizes.every(({ fits }) => fits)).toBe(true);
    expect(new Set(sizes.map(({ controlWidth }) => controlWidth)).size).toBe(1);
    if (width === 1440) {
      expect(sizes[0]?.controlWidth).toBe(400);
      await page.setViewportSize({ width: 900, height: 900 });
      expect(
        (await measure()).every(({ controlWidth, fits }) => controlWidth === 400 && fits),
      ).toBe(true);
      await page.setViewportSize({ width, height: 900 });
    }
    await expect(page.locator("#merge-repositories-projects-group")).not.toHaveAttribute("open");
    await page.screenshot({ path: join(directory, `merging-${width}.png`) });

    await page.keyboard.press("/");
    const search =
      width === 1440
        ? page.locator("[data-settings-search]:visible")
        : page.getByRole("dialog").getByRole("searchbox", { name: "Search settings" });
    await expect(search).toBeFocused();
    if (width === 390) {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    } else {
      await search.blur();
    }
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    for (const gone of ["Workspace default", "Projects", "Issue rules"])
      await expect(page.getByRole("heading", { name: gone, exact: true })).toHaveCount(0);
    await expect(order.locator('option[value="github-queue"]')).toHaveCount(1);
    await expect(page.locator("#default-main-help")).toHaveText(
      "Closeout does not run again after the branch update.",
    );
    await main.selectOption("overlap");
    await expect(page.locator("#default-main-help")).toHaveText(
      "GitHub requires branches to be up to date in acme/platform, so merges there always update the branch and wait for CI. Turn that rule off to merge without an update.",
    );
    const risk = page.locator("#risk-0");
    const originalPaths = await risk.inputValue();
    await risk.fill("deploy/**");
    await expect(save).toBeInViewport();
    await expect(discard).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(main).toHaveValue("ci");
    await expect(risk).toHaveValue(originalPaths);
    await page.locator("#merge-comment-wait-group > summary").click();
    const quiet = page.locator("#merge-comment-quiet");
    await quiet.fill("45");
    await discard.click();
    await expect(quiet).toHaveValue("60");

    await main.selectOption("closeout");
    await page.keyboard.press("Meta+s");
    await expect(page.getByText("Merging settings saved.")).toBeVisible();

    const saved = readMergeSettings(loadSettings(home));
    expect(saved.default).toEqual({ order: "queue", mainMoved: "closeout" });
    expect(readConfigText(home)).not.toContain("[[merge.rules]]");
    expect(saved.repositories).toEqual({
      "acme/platform": {
        packages: ["apps/*", "packages/*"],
        reviewApps: [],
        highRiskPaths: ["src/db/**", "deploy/**"],
      },
    });
    await expect(page.locator("#default-main-help")).toHaveText(
      "A Closeout re-check starts with a fresh retry budget.",
    );

    await page.locator("#merge-ignored-comments-group > summary").click();
    await expect(page.locator("#ignore-bots-0")).toHaveValue(/codecov\[bot\]/);
    await page.locator("#ignore-bots-0").fill("codecov[bot]\nnot a login");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("#ignore-bots-0-error")).toContainText("must be a GitHub login");
    await expect(page.locator("#ignore-bots-0")).toHaveAttribute("aria-invalid", "true");
    await page.locator("#ignore-bots-0").fill("codecov[bot]\ndeploy-bot");
    await page
      .locator("#ignore-markers-0")
      .fill("<!-- add-pr-comment:todo-count -->\n<!-- deploy-security-proof -->");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Merging settings saved.")).toBeVisible();
    expect(readMergeSettings(loadSettings(home)).repositories["acme/platform"]).toEqual({
      packages: ["apps/*", "packages/*"],
      reviewApps: [],
      highRiskPaths: ["src/db/**", "deploy/**"],
      ignoreCommentBots: ["codecov[bot]", "deploy-bot"],
      ignoreCommentMarkers: [
        "<!-- add-pr-comment:todo-count -->",
        "<!-- deploy-security-proof -->",
      ],
    });
    await page.locator("#merge-ignored-comments").screenshot({
      path: join(directory, `merging-ignored-comments-${width}.png`),
    });

    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.evaluate(() => scrollTo(0, 0));

    // Without a merge queue in any repository, only a level that already uses it keeps the choice.
    githubQueues = [];
    await page.reload();
    await expect(page.locator("#merge-settings-form")).toContainText("Used by every project.");
    await expect(page.locator("#default-order")).toBeVisible();
    await expect(page.locator('#default-order option[value="github-queue"]')).toHaveCount(0);
    await page.evaluate(() => scrollTo(0, 0));
    await page.screenshot({
      path: join(directory, `merging-no-github-queue-${width}.png`),
      fullPage: true,
    });

    await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/${queuedItem.id}`);
    await expect(
      page.getByRole("heading", {
        name: "Second in the acme/platform GitHub merge queue, waiting for checks.",
      }),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.screenshot({
      path: join(directory, `run-github-queue-${width}.png`),
      fullPage: true,
    });
    await page.close();
  }
  expect(errors).toEqual([]);
  expect(audits).toContain(
    "Workspace default when main moved: Always update the branch and wait for CI → Always update the branch and run Closeout again",
  );
  console.log(`Settings → Merging checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
  settings.release();
  await close();
}
