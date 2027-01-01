import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnArgv } from "../../closeout-spec";
import type { RunnerBrowser } from "../../runner-protocol";
import { sealedCheckCommand } from "../sealed-launch";
import { trustedCheckInstall } from "../isolated-guest";
import type { ToolTransport } from "../tool";
import { checkBrowser, type CheckBrowser } from "./chromium";
import { BrowserCheckFailure } from "./failure";
import { installApp } from "./install";
import {
  SYSTEM_PATHS,
  appPath,
  checkoutMounts,
  readOnly,
  runtimeMounts,
  type CheckRuntimes,
} from "./sandbox";

export { BrowserCheckFailure } from "./failure";

const byteLimit = 10 * 1024 * 1024;
const CHECK_SECONDS = 600;
const runtime = createRequire(import.meta.url);
const child = fileURLToPath(new URL("./child.ts", import.meta.url));

/* Invariant: What `child.ts` reads. It runs alone in the sandbox, so it can only import types. */
export type SandboxRequest = Omit<RunnerBrowser, "scriptGzip" | "setup" | "install"> & {
  script: string;
  browser: Pick<CheckBrowser, "name" | "executable" | "archive">;
  app: { mounts: readonly string[]; path: string };
};

export function browserSandboxArgs(
  cwd: string,
  driver: { bun: string; playwright: string; child: string },
  runtimes: CheckRuntimes,
) {
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...readOnly([...SYSTEM_PATHS, "/etc/fonts"]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/dev/shm",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/driver",
    "--dir",
    "/driver/node_modules",
    "--dir",
    "/home",
    "--ro-bind",
    driver.bun,
    "/driver/bun",
    "--ro-bind",
    driver.playwright,
    "/driver/node_modules/playwright-core",
    /* Why: Bun can't start a script that was passed as sealed data, because it looks the file up by
     * a name that no longer exists. The runner's own copy belongs to root. */
    "--ro-bind",
    driver.child,
    "/driver/child.ts",
    ...runtimeMounts(runtimes),
    ...checkoutMounts(cwd),
    "--dir",
    "/scratch",
    "--setenv",
    "HOME",
    "/home",
    "--setenv",
    "PATH",
    "/usr/local/bin:/usr/bin:/bin",
    "--chdir",
    "/work",
  ];
}

function failureIn(output: string): { failed: "app" | "browser"; message: string } | undefined {
  try {
    const { failed, message } = JSON.parse(output) as Record<string, unknown>;
    const known = failed === "app" || failed === "browser";
    return known && typeof message === "string" ? { failed, message } : undefined;
  } catch {
    // Why: Without a report from inside, the sandbox itself stopped.
    return undefined;
  }
}

export async function runBrowser(
  request: RunnerBrowser,
  options: {
    cwd: string;
    store: string;
    runtimes: CheckRuntimes;
    signal: AbortSignal;
  } & ToolTransport,
) {
  const { signal, runtimes } = options;
  if (!Bun.which("bwrap", { PATH: "/usr/bin:/bin" }))
    throw new BrowserCheckFailure("Page checks need bubblewrap on the runner.");
  const cwd = realpathSync(options.cwd);
  const driver = {
    bun: trustedCheckInstall(process.execPath),
    playwright: trustedCheckInstall(dirname(runtime.resolve("playwright-core/package.json")), true),
    child: trustedCheckInstall(child),
  };
  const browser = await checkBrowser(options);
  const { scriptGzip, setup = [], install, ...visit } = request;
  const prepare = { cwd, bun: driver.bun, runtimes, signal };
  for (const { id, run, timeoutSeconds: seconds } of setup) {
    const attempt = () => installApp(run, { ...prepare, name: `setup item ${id}`, seconds });
    await attempt().catch(attempt);
  }
  if (install) await installApp(install, prepare);
  const scratch = mkdtempSync(join(tmpdir(), "paws-browser-"));
  try {
    const content = Buffer.from(
      JSON.stringify({
        ...visit,
        script: gunzipSync(Buffer.from(scriptGzip, "base64"), {
          maxOutputLength: 1024 * 1024,
        }).toString("utf8"),
        browser: {
          name: browser.name,
          executable: browser.executable,
          archive: browser.archive,
        },
        app: {
          mounts: [...readOnly(SYSTEM_PATHS), ...runtimeMounts(runtimes)],
          path: appPath(runtimes),
        },
      } satisfies SandboxRequest),
    );
    const requestPath = join(scratch, "request.json");
    writeFileSync(requestPath, content, { mode: 0o600, flag: "wx" });
    const ran = await spawnArgv(
      sealedCheckCommand(
        [...browserSandboxArgs(cwd, driver, runtimes), ...browser.mounts],
        ["/driver/bun", "--no-env-file", "--config=/dev/null", "/driver/child.ts"],
        [
          {
            source: requestPath,
            dest: "/scratch/request.json",
            sha256: createHash("sha256").update(content).digest("hex"),
            sizeBytes: content.length,
            mode: "0400",
          },
          ...browser.files,
        ],
      ),
      cwd,
      { PATH: "/usr/bin:/bin" },
      CHECK_SECONDS,
      undefined,
      byteLimit + 1,
      { signal, stderrTailBytes: 8192 },
    );
    signal.throwIfAborted();
    if (ran.timedOut)
      throw new BrowserCheckFailure(
        `The page check ran longer than ${CHECK_SECONDS / 60} minutes.`,
      );
    if (ran.exitCode !== 0) {
      const failure = failureIn(ran.stdout);
      if (!failure)
        throw new BrowserCheckFailure("The page check's sandbox did not start.", ran.stderr);
      throw new BrowserCheckFailure(
        failure.failed === "app"
          ? "The app did not start for the page check."
          : `The page check failed in ${browser.name}.`,
        failure.message,
      );
    }
    if (!ran.stdoutBytes.length) throw new BrowserCheckFailure("The browser returned no results.");
    if (ran.stdoutBytes.length > byteLimit)
      throw new BrowserCheckFailure("The page check's result is larger than 10 MiB.");
    return ran.stdoutBytes;
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
