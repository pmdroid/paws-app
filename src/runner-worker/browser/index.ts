import { createRequire } from "node:module";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunnerBrowser } from "../../runner-protocol";

const byteLimit = 10 * 1024 * 1024;
const runtime = createRequire(import.meta.url);
const child = fileURLToPath(new URL("./child.ts", import.meta.url));

export function browserSandboxArgs(
  cwd: string,
  scratch: string,
  bun: string,
  playwright: string,
  entry: string,
) {
  const mounts = [
    "/usr",
    "/bin",
    "/lib",
    "/lib64",
    "/sbin",
    "/etc/fonts",
    "/etc/passwd",
    "/etc/group",
    "/etc/ld.so.cache",
    "/etc/chromium",
    "/etc/chromium.d",
  ]
    .filter((path) => existsSync(path))
    .flatMap((path) => ["--ro-bind", path, path]);
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...mounts,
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
    bun,
    "/driver/bun",
    "--ro-bind",
    playwright,
    "/driver/node_modules/playwright-core",
    "--ro-bind",
    entry,
    "/driver/child.ts",
    "--bind",
    cwd,
    "/work",
    "--bind",
    scratch,
    "/scratch",
    "--setenv",
    "HOME",
    "/home",
    "--setenv",
    "PATH",
    "/usr/local/bin:/usr/bin:/bin",
    "--chdir",
    "/work",
    "--",
    "/driver/bun",
    "--no-env-file",
    "--config=/dev/null",
    "/driver/child.ts",
  ];
}

export async function runBrowser(request: RunnerBrowser, cwd: string, signal: AbortSignal) {
  const bwrap = Bun.which("bwrap", { PATH: "/usr/bin:/bin" });
  if (!bwrap) throw new Error("Browser checks need bubblewrap on the runner.");
  const scratch = mkdtempSync(join(tmpdir(), "paws-browser-"));
  try {
    writeFileSync(
      join(scratch, "request.json"),
      JSON.stringify({
        ...request,
        scriptGzip: undefined,
        script: gunzipSync(Buffer.from(request.scriptGzip, "base64"), {
          maxOutputLength: 1024 * 1024,
        }).toString("utf8"),
      }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
    const bun = realpathSync(process.execPath);
    const playwright = dirname(runtime.resolve("playwright-core/package.json"));
    const running = Bun.spawn(
      [bwrap, ...browserSandboxArgs(realpathSync(cwd), scratch, bun, playwright, child)],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
      },
    );
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for await (const chunk of running.stdout) {
        length += chunk.length;
        if (length > byteLimit) throw new Error("Browser result exceeds the artifact limit.");
        chunks.push(chunk);
      }
      if ((await running.exited) !== 0)
        throw new Error("Browser check failed: sandbox, app or browser unavailable.");
      const buffer = Buffer.concat(chunks, length);
      if (!length) throw new Error("Browser returned no results.");
      return buffer;
    } finally {
      running.kill();
      await running.exited;
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
