// Pictures of the dashboard's pages on fixture data, one PNG per screen, width and theme.
// Usage: bun run build:dashboard && bun scripts/dashboard-screenshots.ts <dir> [--lenient] [screen…]
import { chromium, type Browser } from "@playwright/test";
import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { replaceWorkspaceRepositories } from "../src/db";
import { startDashboardFixture } from "../test/dashboard-fixture";
import { SCREEN_NOW, type Screen } from "../test/dashboard-screens/screen";

const SCHEMES = ["light", "dark"] as const;
const WIDTHS = [1440, 1024];
const PARALLEL = 4;
const SCREENS = join(import.meta.dir, "../test/dashboard-screens");

type Shot = { screen: Screen; width: number; scheme: (typeof SCHEMES)[number] };

async function loadScreens(names: string[]): Promise<Screen[]> {
  const screens: Screen[] = [];
  for (const file of readdirSync(SCREENS).toSorted()) {
    if (!file.endsWith(".ts") || file === "screen.ts") continue;
    const module: { default: Screen[] } = await import(join(SCREENS, file));
    screens.push(...module.default);
  }
  const all = screens.map((screen) => screen.name);
  const wrong = all.filter((name, i) => !/^[a-z0-9-]+$/.test(name) || all.indexOf(name) !== i);
  if (wrong.length > 0) throw new Error(`Screen names must be unique slugs: ${wrong.join(", ")}`);
  const unknown = names.filter((name) => !all.includes(name));
  if (unknown.length > 0) throw new Error(`No such screen: ${unknown.join(", ")}`);
  return names.length === 0 ? screens : screens.filter((screen) => names.includes(screen.name));
}

async function capture(
  browser: Browser,
  site: { origin: string; cookie: string },
  { screen, width, scheme }: Shot,
  path: string,
): Promise<void> {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: scheme,
    timezoneId: "UTC",
    locale: "en-US",
    reducedMotion: "reduce",
  });
  try {
    await context.setExtraHTTPHeaders({ cookie: site.cookie });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date(screen.now ?? SCREEN_NOW));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== site.origin) return await route.abort();
      const answer = screen.api?.[url.pathname];
      if (answer !== undefined && route.request().method() === "GET")
        return await route.fulfill({ json: answer });
      if (url.pathname !== "/api/auth/session") return await route.continue();
      const response = await route.fetch();
      return await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          user: { name: "Aisha Khan", email: "aisha@example.com" },
          workspaces: [{ id: "workspace", name: "Acme" }],
          setup: { repositories: 2, complete: true },
        },
      });
    });
    await page.goto(`${site.origin}/dashboard${screen.path === "/" ? "" : screen.path}`);
    await page
      .locator(screen.ready ?? "#content h1")
      .first()
      .waitFor({ timeout: 15_000 });
    const settle = async () => {
      await page.evaluate(async () => {
        await Promise.all([
          document.fonts.load('400 13px "Inter"'),
          document.fonts.load('500 12px "Geist Mono"'),
        ]);
        await document.fonts.ready;
        let last = "";
        let same = 0;
        for (let i = 0; i < 100 && same < 6; i++) {
          await new Promise((done) => setTimeout(done, 100));
          const now = document.body.innerHTML;
          same = now === last ? same + 1 : 0;
          last = now;
        }
      });
    };
    await settle();
    if (screen.act) {
      await screen.act(page);
      await settle();
    }
    if (errors.length > 0) throw new Error(`the page threw: ${errors.join("; ")}`);
    await page.screenshot({ path, animations: "disabled", caret: "hide" });
  } finally {
    await context.close();
  }
}

async function main(args: string[]): Promise<number> {
  const lenient = args.includes("--lenient");
  const [directory, ...names] = args.filter((arg) => arg !== "--lenient");
  if (!directory) throw new Error("Provide a directory for the pictures.");
  const out = resolve(directory);
  mkdirSync(out, { recursive: true });
  const screens = await loadScreens(names);
  const shots: Shot[] = screens.flatMap((screen) =>
    (screen.widths ?? WIDTHS).flatMap((width) =>
      SCHEMES.map((scheme) => ({ screen, width, scheme })),
    ),
  );
  const fixture = await startDashboardFixture({ agentSettings: true });
  await replaceWorkspaceRepositories(fixture.db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [
      { repository: "acme/platform", teamId: "team" },
      { repository: "acme/web", teamId: "team" },
    ],
    now: Date.now(),
  });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const failed: string[] = [];
  const next = shots.values();
  try {
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (const shot of next) {
          const file = `${shot.screen.name}-${shot.width}-${shot.scheme}.png`;
          try {
            await capture(
              browser,
              { origin: fixture.origin, cookie: fixture.adminCookie },
              shot,
              join(out, file),
            );
            console.log(file);
          } catch (error) {
            failed.push(file);
            console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }),
    );
  } finally {
    await browser.close();
    await fixture.close();
  }
  console.log(`${shots.length - failed.length} of ${shots.length} pictures in ${out}`);
  return failed.length > 0 && !lenient ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
