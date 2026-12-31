import { chromium } from "playwright-core";
import type { SandboxRequest } from "./index";

const request = (await Bun.file("/scratch/request.json").json()) as SandboxRequest;
const origin = `http://127.0.0.1:${request.preview.port}`;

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
    ...request.app.mounts,
    "--bind",
    "/work",
    "/work",
    "--setenv",
    "HOME",
    "/home",
    "--setenv",
    "PATH",
    request.app.path,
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
    `exec 2>&1\n${request.preview.command}`,
  ],
  { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
);
let said = "";
/* Why: The app writes everything to stdout. Only the sandbox itself uses stderr, when it can't start. */
const read = async (stream: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  for await (const chunk of stream)
    said = (said + decoder.decode(chunk, { stream: true })).slice(-4096);
};
const reading = Promise.all([read(app.stdout), read(app.stderr)]);

class AppFailure extends Error {}

async function appStopped(message: string): Promise<AppFailure> {
  app.kill();
  await app.exited;
  await Promise.race([reading, Bun.sleep(1000)]);
  return new AppFailure(`${message}\n${said}`.trim());
}

try {
  const deadline = Date.now() + 120_000;
  while (true) {
    if (app.exitCode !== null)
      throw await appStopped(`Its start command ended with exit code ${app.exitCode}.`);
    if (Date.now() >= deadline)
      throw await appStopped(`It did not answer on port ${request.preview.port} in 2 minutes.`);
    try {
      const result = await fetch(origin, { redirect: "manual", signal: AbortSignal.timeout(1000) });
      await result.body?.cancel();
      break;
    } catch {
      await Bun.sleep(250);
    }
  }
  const { name, executable, archive } = request.browser;
  if (archive) {
    const unpacked = Bun.spawnSync(
      ["/usr/bin/python3", "-I", "-m", "zipfile", "-e", archive.path, archive.folder],
      { env: { PATH: "/usr/bin:/bin" } },
    );
    if (unpacked.exitCode !== 0)
      throw new Error(`The browser could not be unpacked: ${unpacked.stderr.toString()}`);
    // Why: Python's unzip drops the execute bit.
    Bun.spawnSync(["/bin/chmod", "-R", "u+rwX,a+x", archive.folder]);
  }
  const browser = await chromium.launch({
    executablePath: executable,
    chromiumSandbox: true,
    headless: true,
    args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    env: { HOME: "/home", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
  });
  try {
    const rows: unknown[] = [];
    let bytes = 0;
    for (const path of request.paths) {
      if (app.exitCode !== null)
        throw await appStopped(`It stopped with exit code ${app.exitCode} before ${path} opened.`);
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
        const row = {
          path,
          status,
          result,
          screenshotBase64: screenshot.toString("base64"),
          browser: `${name} ${browser.version()}`,
        };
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
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      failed: error instanceof AppFailure ? "app" : "browser",
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  app.kill();
  await app.exited;
}
