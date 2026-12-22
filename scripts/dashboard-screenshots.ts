// Pictures of the dashboard's pages on fixture data, one PNG per screen, width and theme.
// Usage: bun run build:dashboard && bun scripts/dashboard-screenshots.ts <dir> [--base <build>] [screen…]
// With --base, the same screens are opened with that other dashboard build too. The pictures that
// look different go to <dir>/changed, with the other build's picture as before-<name>.
import { chromium, type Browser, type Page } from "@playwright/test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { replaceWorkspaceRepositories } from "../src/db";
import { startDashboardFixture } from "../test/dashboard-fixture";
import { SCREEN_NOW, type Screen } from "../test/dashboard-screens/screen";

const SCHEMES = ["light", "dark"] as const;
const WIDTHS = [1440, 1024];
const PARALLEL = 4;
const SCREENS = join(import.meta.dir, "../test/dashboard-screens");

/** A pixel counts as different from this much of one colour channel; antialiasing stays below. */
const CHANNEL = 40;
const PIXELS = 12;

type Site = { origin: string; cookie: string };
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
  site: Site,
  { screen, width, scheme }: Shot,
  build: string | null,
): Promise<Buffer> {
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
      if (build !== null && route.request().resourceType() === "document") {
        const file = url.pathname.endsWith("/transcript") ? "transcript.html" : "index.html";
        const html = readFileSync(join(build, file), "utf8");
        return await route.fulfill({
          contentType: "text/html",
          body: html.replace('<base href="/" />', '<base href="/dashboard/" />'),
        });
      }
      if (build !== null && url.pathname.startsWith("/dashboard/assets/"))
        return await route.fulfill({ path: join(build, "assets", basename(url.pathname)) });
      const answer = screen.api?.[url.pathname + url.search] ?? screen.api?.[url.pathname];
      if (answer !== undefined && route.request().method() === "GET")
        return await route.fulfill({ status: screen.status?.[url.pathname] ?? 200, json: answer });
      const picture = screen.pictures?.[url.pathname];
      if (picture !== undefined)
        return await route.fulfill({ contentType: "image/svg+xml", body: picture });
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
    return await page.screenshot({ animations: "disabled", caret: "hide" });
  } finally {
    await context.close();
  }
}

/** How many pixels of two pictures differ enough to see. */
async function differentPixels(page: Page, before: Buffer, after: Buffer): Promise<number> {
  return await page.evaluate(
    async ({ pictures, channel }) => {
      const [a, b] = await Promise.all(
        pictures.map(async (picture) => {
          const image = new Image();
          image.src = `data:image/png;base64,${picture}`;
          await image.decode();
          const canvas = new OffscreenCanvas(image.width, image.height);
          const context = canvas.getContext("2d")!;
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height);
        }),
      );
      if (a!.width !== b!.width || a!.height !== b!.height) return Infinity;
      let count = 0;
      for (let i = 0; i < a!.data.length; i += 4)
        if ([0, 1, 2].some((c) => Math.abs(a!.data[i + c]! - b!.data[i + c]!) > channel)) count++;
      return count;
    },
    { pictures: [before.toString("base64"), after.toString("base64")], channel: CHANNEL },
  );
}

async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { base: { type: "string" } },
  });
  const [directory, ...names] = positionals;
  if (!directory) throw new Error("Provide a directory for the pictures.");
  const build = values.base === undefined ? null : resolve(values.base);
  if (build !== null && !existsSync(join(build, "index.html")))
    throw new Error(`No dashboard build in ${build}`);
  const out = resolve(directory);
  const changed = join(out, "changed");
  mkdirSync(changed, { recursive: true });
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
  const site = { origin: fixture.origin, cookie: fixture.adminCookie };
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const failed: string[] = [];
  let different = 0;
  const next = shots.values();
  const worker = async () => {
    const compare = await browser.newPage();
    for (const shot of next) {
      const file = `${shot.screen.name}-${shot.width}-${shot.scheme}.png`;
      try {
        const after = await capture(browser, site, shot, null);
        writeFileSync(join(out, file), after);
        if (build === null) continue;
        const before = await capture(browser, site, shot, build).catch((error: unknown) => {
          console.log(`${file}: no picture before: ${String(error)}`);
          return null;
        });
        if (before !== null && (await differentPixels(compare, before, after)) <= PIXELS) continue;
        copyFileSync(join(out, file), join(changed, file));
        if (before !== null) writeFileSync(join(changed, `before-${file}`), before);
        different++;
        console.log(`${file}: different`);
      } catch (error) {
        failed.push(file);
        console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } finally {
    await browser.close();
    await fixture.close();
  }
  console.log(
    `${shots.length - failed.length} of ${shots.length} pictures in ${out}${build === null ? "" : `, ${different} different`}`,
  );
  return failed.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
