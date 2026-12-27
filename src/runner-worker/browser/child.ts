import { chromium } from "playwright-core";
import { existsSync } from "node:fs";
import type { RunnerBrowser } from "../../runner-protocol";

const request = (await Bun.file("/scratch/request.json").json()) as Omit<
  RunnerBrowser,
  "scriptGzip"
> & { script: string };
const origin = `http://127.0.0.1:${request.preview.port}`;
const mounts = [
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/sbin",
  "/etc/passwd",
  "/etc/group",
  "/etc/ld.so.cache",
]
  .filter((path) => existsSync(path))
  .flatMap((path) => ["--ro-bind", path, path]);

/* Security: An app shares the private loopback network with Chromium, not the browser's
 * process view, driver files or report directory. */
const app = Bun.spawn(
  [
    "/usr/bin/bwrap",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...mounts,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home",
    "--dir",
    "/tools",
    "--ro-bind",
    "/driver/bun",
    "/tools/bun",
    "--bind",
    "/work",
    "/work",
    "--setenv",
    "HOME",
    "/home",
    "--setenv",
    "PATH",
    "/tools:/usr/local/bin:/usr/bin:/bin",
    "--setenv",
    "HOST",
    "127.0.0.1",
    "--setenv",
    "PORT",
    String(request.preview.port),
    ...Object.entries(request.preview.fixtures ?? {}).flatMap(([key, value]) => [
      "--setenv",
      key,
      value,
    ]),
    "--chdir",
    "/work",
    "--",
    "/bin/sh",
    "-c",
    request.preview.command,
  ],
  { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
);
try {
  const deadline = Date.now() + 120_000;
  while (true) {
    if (app.exitCode !== null || Date.now() >= deadline)
      throw new Error("The trusted start command did not start an app.");
    try {
      const result = await fetch(origin, { redirect: "manual", signal: AbortSignal.timeout(1000) });
      await result.body?.cancel();
      break;
    } catch {
      await Bun.sleep(250);
    }
  }
  const executablePath = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].find((path) => existsSync(path));
  if (!executablePath) throw new Error("Chromium is not installed.");
  const browser = await chromium.launch({
    executablePath,
    chromiumSandbox: true,
    headless: true,
    args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    env: { HOME: "/home", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
  });
  try {
    const rows: unknown[] = [];
    let bytes = 0;
    for (const path of request.paths) {
      if (app.exitCode !== null) throw new Error("The app stopped.");
      const context = await browser.newContext({
        viewport: request.viewport,
        colorScheme: request.colorScheme,
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      try {
        await context.route("**/*", async (route) => {
          const sameOrigin = new URL(route.request().url()).origin === origin;
          if (sameOrigin) await route.continue();
          else await route.abort("blockedbyclient");
        });
        await context.routeWebSocket("**/*", async (route) => {
          if (route.url().startsWith(origin.replace("http:", "ws:") + "/")) route.connectToServer();
          else await route.close();
        });
        const page = await context.newPage();
        if (request.fixedTime) await page.clock.setFixedTime(new Date(request.fixedTime));
        const response = await page.goto(origin + path, { waitUntil: "load", timeout: 30_000 });
        if (!response || new URL(page.url()).origin !== origin)
          throw new Error("Page did not open.");
        const status = response.status();
        let result: unknown = null;
        if (status >= 200 && status < 300) {
          // Security: Candidate JavaScript cannot replace the injected scanner's global binding.
          const session = await context.newCDPSession(page);
          const frame = await session.send("Page.getFrameTree");
          const { executionContextId } = await session.send("Page.createIsolatedWorld", {
            frameId: frame.frameTree.frame.id,
            worldName: "paws-check",
          });
          const evaluated = await session.send("Runtime.evaluate", {
            expression: request.script,
            contextId: executionContextId,
            awaitPromise: true,
            returnByValue: true,
            timeout: 30_000,
          });
          if (evaluated.exceptionDetails || !("value" in evaluated.result))
            throw new Error("The page script did not return JSON.");
          result = evaluated.result.value;
        }
        const screenshot = await page.screenshot({
          type: "png",
          timeout: 30_000,
          animations: request.disableAnimations ? "disabled" : "allow",
          mask: request.ignoreSelectors?.map((selector) => page.locator(selector)),
        });
        if (screenshot.length > 2 * 1024 * 1024) throw new Error("A screenshot exceeds 2 MiB.");
        const row = { path, status, result, screenshotBase64: screenshot.toString("base64") };
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > 10 * 1024 * 1024 - 2) throw new Error("Browser result exceeds 10 MiB.");
        rows.push(row);
      } finally {
        await context.close();
      }
    }
    process.stdout.write(JSON.stringify(rows));
  } finally {
    await browser.close();
  }
} finally {
  app.kill();
  await app.exited;
}
