import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunnerBrowser } from "../../runner-protocol";
import { sealedCheckCommand } from "../sealed-launch";
import { trustedCheckInstall } from "../isolated-guest";

const byteLimit = 10 * 1024 * 1024;
const runtime = createRequire(import.meta.url);
const child = fileURLToPath(new URL("./child.ts", import.meta.url));

export function browserSandboxArgs(cwd: string, bun: string, playwright: string) {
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
    "--bind",
    cwd,
    "/work",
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

export async function runBrowser(request: RunnerBrowser, cwd: string, signal: AbortSignal) {
  if (!Bun.which("bwrap", { PATH: "/usr/bin:/bin" }))
    throw new Error("Browser checks need bubblewrap on the runner.");
  const scratch = mkdtempSync(join(tmpdir(), "paws-browser-"));
  try {
    const content = Buffer.from(
      JSON.stringify({
        ...request,
        scriptGzip: undefined,
        script: gunzipSync(Buffer.from(request.scriptGzip, "base64"), {
          maxOutputLength: 1024 * 1024,
        }).toString("utf8"),
      }),
    );
    const requestPath = join(scratch, "request.json");
    writeFileSync(requestPath, content, { mode: 0o600, flag: "wx" });
    const bun = trustedCheckInstall(process.execPath);
    const playwright = trustedCheckInstall(
      dirname(runtime.resolve("playwright-core/package.json")),
      true,
    );
    const entry = trustedCheckInstall(child);
    const source = readFileSync(entry);
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const args = sealedCheckCommand(
      browserSandboxArgs(realpathSync(cwd), bun, playwright),
      ["/driver/bun", "--no-env-file", "--config=/dev/null", "/driver/child.ts"],
      [
        {
          source: requestPath,
          dest: "/scratch/request.json",
          sha256: digest(content),
          sizeBytes: content.length,
          mode: "0400",
        },
        {
          source: entry,
          dest: "/driver/child.ts",
          sha256: digest(source),
          sizeBytes: source.length,
          mode: "0400",
        },
      ],
    );
    const running = Bun.spawn(args, {
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
    });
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
