import "../test/host-addresses";
import { chromium, expect } from "@playwright/test";
import { startDashboardFixture } from "../test/dashboard-fixture";
import screens from "../test/dashboard-screens/onboarding";

/* Why: The same examples used for public screenshots also exercise navigation. The API tests use the database separately. */
const requested = process.argv.slice(2);
for (const name of requested)
  if (!screens.some((s) => s.name === name)) throw new Error("Unknown onboarding example " + name);
const fixture = await startDashboardFixture();
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
});
try {
  for (const screen of screens) {
    if (requested.length && !requested.includes(screen.name)) continue;
    const local = screen.name.includes("-local-");
    const member = screen.name.includes("-member-");
    const fresh = screen.name.endsWith("-fresh");
    for (const width of [1440, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        hasTouch: width === 390,
        colorScheme: width === 390 ? "dark" : "light",
        reducedMotion: "reduce",
        extraHTTPHeaders: { cookie: member ? fixture.cookie : fixture.adminCookie },
      });
      const page = await context.newPage();
      const requests: string[] = [];
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const api: Record<string, unknown> = {
        ...screen.api,
        "/api/work": { canStart: true, reason: null, repositories: ["acme/web"] },
      };
      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== fixture.origin) return route.abort();
        if (url.pathname.startsWith("/api/")) {
          requests.push(url.pathname);
          if (req.method() !== "GET") {
            errors.push(req.method() + " " + url.pathname);
            return route.abort();
          }
          const answer = api[url.pathname];
          if (answer !== undefined) return route.fulfill({ json: answer });
        }
        return route.continue();
      });
      try {
        const dashboard = fixture.origin + "/dashboard";
        await page.goto(dashboard + screen.path);
        await expect(page.locator(screen.ready!)).toBeVisible();
        await expect(page.locator(".sample-pill, .issue-review")).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        if (member && local) {
          await expect(page.locator(".ob-owner-only")).toContainText("owner");
          await expect(page.locator(".ob-flow")).toHaveCount(0);
        } else {
          const track = page.locator(".ob-steps");
          if (width === 390) await page.locator(".ob-mobile-step").tap();
          await expect(track).toBeVisible();
          const steps = track.getByRole("button");
          const start = steps.first();
          if (member) {
            await expect(track).not.toContainText("Set up issue VMs");
            const payer = (api["/api/setup"] as { workspacePays: boolean }).workspacePays;
            await expect(
              track.locator(".ob-nav-step").filter({ hasText: "Agent accounts" }),
            ).toHaveCount(payer ? 0 : 1);
            expect(
              requests.filter((path) =>
                [
                  "/api/settings/plugins",
                  "/api/settings/plugins/projects",
                  "/api/repositories",
                  "/api/runners",
                ].includes(path),
              ),
            ).toEqual([]);
          }
          const meter = page.getByRole("progressbar");
          const before = await meter.getAttribute("aria-valuenow");
          if (!fresh) expect(before).toBe(await meter.getAttribute("aria-valuemax"));
          else expect(before).not.toBe(await meter.getAttribute("aria-valuemax"));
          if (width === 390) await start.tap();
          else {
            await start.focus();
            await page.keyboard.press("Enter");
          }
          await expect(page).toHaveURL(/#start$/);
          if (local) await expect(page.locator(".ob-current")).toContainText("~/.paws");
          await page.reload();
          await expect(page.locator('.ob-nav-step[aria-current="step"]')).toHaveCount(1);
          await expect(page.locator(".ob-nav-step").first()).toHaveAttribute(
            "aria-current",
            "step",
          );
          await expect(meter).toHaveAttribute("aria-valuenow", before!);
          if (width === 390) await page.locator(".ob-mobile-step").tap();
          await steps.last().click();
          await expect(page).toHaveURL(/#work$/);
          await expect(page.locator(".ob-current")).toContainText("First task");
          await expect(meter).toHaveAttribute("aria-valuenow", before!);
          await page.goBack();
          await expect(page).toHaveURL(/#start$/);
          await expect(page.locator(".ob-nav-step").first()).toHaveAttribute(
            "aria-current",
            "step",
          );
          if (!fresh && width === 1440) {
            api["/api/setup"] = { ...(api["/api/setup"] as object), delegated: false };
            await page.goto(dashboard + screen.path + "#work");
            await page.reload();
            const panel = local ? "new-work-panel" : "issue-start-panel";
            await page.locator('.ob-current a[href$="#' + panel + '"]').click();
            await expect(page.locator("#" + panel)).toBeVisible();
            await expect(page).toHaveURL(/\/issues$/);
            await page.keyboard.press("Escape");
            await expect(page.locator("#" + panel)).toBeHidden();
            await page.goBack();
            await expect(page).toHaveURL(/\/onboarding#work$/);
          }
          if (member && !fresh) {
            requests.length = 0;
            await page.goto(dashboard + "/workspace/plugins");
            await expect(page).toHaveURL(/\/settings\/account$/);
            await page.goto(dashboard + "/runners");
            await expect(page).toHaveURL((url) => /^\/dashboard\/?$/.test(url.pathname));
            expect(
              requests.filter((path) =>
                [
                  "/api/runners",
                  "/api/settings/plugin-packages",
                  "/api/settings/plugins/projects",
                ].includes(path),
              ),
            ).toEqual([]);
          }
        }
        expect(errors).toEqual([]);
        console.log("PASS", screen.name, width);
      } catch (error) {
        console.error(screen.name, width, page.url(), requests);
        throw error;
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await fixture.close();
}
