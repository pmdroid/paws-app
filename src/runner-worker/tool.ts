import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  closeSync,
  existsSync,
  lstatSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { spawnArgv } from "../closeout-spec";
import { journalCaught } from "../journal";
import { publicAddress } from "../public-address";
import { sealedCheckCommand } from "./sealed-launch";
import { RUNNER_TOOL_LIMITS, redactAgentText, type RunnerTool } from "../runner-protocol";

const REDIRECTS = 5;
const DOWNLOAD_MS = 300_000;
const STDERR_TAIL_BYTES = 4_096;

export type ToolTransport = {
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  limits?: { toolBytes: number; outputBytes: number };
};

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function open(raw: string, transport: ToolTransport, signal: AbortSignal) {
  let url = new URL(raw);
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    if (url.protocol !== "https:" || url.port || url.username || url.password)
      throw new Error("The tool address must be plain HTTPS on port 443.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await (transport.resolve ?? ((name) => lookup(name, { all: true })))(host);
    signal.throwIfAborted();
    const address = addresses[0];
    if (!address || !addresses.every(publicAddress))
      throw new Error(`The tool address ${host} is not on the public internet.`);
    /* Security: The connection goes to the address that was checked, so a second DNS answer can't
     * send it into a private network.
     */
    const pinned = new URL(url);
    pinned.hostname = address.family === 6 ? `[${address.address}]` : address.address;
    const options = {
      redirect: "manual",
      signal,
      headers: { host: url.host, "accept-encoding": "identity" },
      tls: {
        serverName: host,
        checkServerIdentity: (_host: string, certificate: PeerCertificate) =>
          checkServerIdentity(host, certificate),
      },
    } satisfies RequestInit & {
      tls: { serverName: string; checkServerIdentity: typeof checkServerIdentity };
    };
    const response = await (transport.fetch ?? fetch)(pinned, options);
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location) return response;
    await response.body?.cancel().catch(() => undefined);
    url = new URL(location, url);
  }
  throw new Error("The tool address redirects too often.");
}

async function download(
  tool: RunnerTool,
  transport: ToolTransport,
  limit: number,
  outer: AbortSignal,
): Promise<Buffer> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(DOWNLOAD_MS)]);
  const response = await open(tool.url, transport, signal);
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Downloading ${tool.name} failed: HTTP ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error(`${tool.name} is larger than ${limit} bytes.`);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  const bytes = Buffer.concat(chunks, size);
  if (digest(bytes) !== tool.sha256)
    throw new Error(`${tool.name} does not match its checksum and was not run.`);
  return bytes;
}

function stored(path: string, sha256: string, limit: number): Buffer | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      // Security: Bound reads from the shared cache even when another turn replaces or grows a file.
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > limit) return null;
      const bytes = Buffer.alloc(file.size);
      for (let offset = 0; offset < bytes.length;) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) return null;
        offset += count;
      }
      if (digest(bytes) === sha256) return bytes;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      journalCaught(error, "runner-worker.tool.stored", null);
  }
  return null;
}

export async function runTool(
  input: {
    tool: RunnerTool;
    cwd: string;
    store: string;
    temporary: string;
    signal: AbortSignal;
  } & ToolTransport,
): Promise<{ exitCode: number; durationMs: number; bytes: Buffer; stderrTail: string }> {
  const { signal } = input;
  const stage = input.tool.stage;
  const platform = process.arch;
  if (stage && platform !== "x64" && platform !== "arm64")
    throw new Error("This check tool has no download for the runner architecture.");
  const chosen = stage?.downloads[platform as "x64" | "arm64"];
  const tool = { ...input.tool, ...(chosen ?? {}) };
  if (stage) {
    for (const path of stage.refuseCandidateFiles ?? []) {
      try {
        lstatSync(join(input.cwd, path));
        throw new Error("The checkout contains a scanner configuration not allowed by this check.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  const limits = input.limits ?? RUNNER_TOOL_LIMITS;
  mkdirSync(input.store, { recursive: true, mode: 0o700 });
  const kept = join(input.store, tool.sha256);
  let program = stored(kept, tool.sha256, limits.toolBytes);
  if (!program) {
    program = await download(tool, input, limits.toolBytes, signal);
    const pending = `${kept}.${randomUUID()}`;
    try {
      writeFileSync(pending, program, { flag: "wx", mode: 0o600 });
      renameSync(pending, kept);
    } finally {
      rmSync(pending, { force: true });
    }
  }
  // Security: Other work on this runner can write to the store, so the checked bytes run from this execution's own folder.
  if (chosen?.archiveMember) {
    const archive = join(input.temporary, "download.tar.gz");
    writeFileSync(archive, program, { flag: "wx", mode: 0o600 });
    const extracted = await spawnArgv(
      ["/usr/bin/tar", "-xOzf", archive, "--", chosen.archiveMember],
      input.temporary,
      { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: input.temporary },
      30,
      undefined,
      limits.toolBytes + 1,
      { signal },
    );
    if (
      extracted.exitCode !== 0 ||
      extracted.timedOut ||
      extracted.stdoutBytes.length === 0 ||
      extracted.stdoutBytes.length > limits.toolBytes
    )
      throw new Error("The checked tool archive did not contain its bounded executable.");
    program = Buffer.from(extracted.stdoutBytes);
  }
  const executable = join(input.temporary, tool.name);
  writeFileSync(executable, program, { flag: "wx", mode: 0o700 });
  const home = join(input.temporary, ".home");
  mkdirSync(home, { mode: 0o700 });
  const toolDir = join(input.temporary, "config");
  if (stage) {
    mkdirSync(toolDir, { mode: 0o700 });
    for (const file of stage.trustedFiles ?? [])
      writeFileSync(join(toolDir, file.path), file.content, { flag: "wx", mode: 0o400 });
  }
  // Security: The runner worker can see other accounts on its host. Do not let a
  // check tool inherit that filesystem; if user namespaces are unavailable it blocks.
  const isolated = stage
    ? [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        ...["/usr", "/lib", "/lib64", "/bin"].flatMap((path) =>
          existsSync(path) ? ["--ro-bind", path, path] : [],
        ),
        "--ro-bind",
        input.cwd,
        "/repo",
        "--size",
        "67108864",
        "--tmpfs",
        "/tool",
        "--dir",
        "/tool/.home",
        "--dir",
        "/tool/config",
        "--chdir",
        "/repo",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--setenv",
        "HOME",
        "/tool/.home",
        "--setenv",
        "TMPDIR",
        "/tool",
      ]
    : [executable, ...tool.args];
  const argv = stage
    ? sealedCheckCommand(
        isolated,
        [
          "/tool/" + tool.name,
          ...tool.args.map((arg) => arg.replaceAll("${toolDir}", "/tool/config")),
        ],
        [
          {
            source: executable,
            dest: "/tool/" + tool.name,
            sha256: digest(program),
            sizeBytes: program.length,
            mode: "0555",
          },
          ...(stage.trustedFiles ?? []).map((file) => ({
            source: join(toolDir, file.path),
            dest: "/tool/config/" + file.path,
            sha256: digest(Buffer.from(file.content)),
            sizeBytes: Buffer.byteLength(file.content),
            mode: "0400" as const,
          })),
        ],
      )
    : isolated;
  const started = performance.now();
  const ran = await spawnArgv(
    argv,
    input.cwd,
    // Security: Nothing is inherited from the worker, so no credential can reach the tool.
    { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: home, TMPDIR: input.temporary },
    tool.timeoutSeconds,
    undefined,
    limits.outputBytes + 1,
    { signal, stderrTailBytes: STDERR_TAIL_BYTES },
  );
  signal.throwIfAborted();
  if (!ran.started || (stage && /^(bwrap:|paws sealed launch:)/.test(ran.stderr)))
    throw new Error(`${tool.name} could not start in its isolated environment.`);
  if (ran.timedOut) throw new Error(`${tool.name} ran longer than ${tool.timeoutSeconds} seconds.`);
  if (ran.stdoutBytes.length > limits.outputBytes)
    throw new Error(`${tool.name} wrote more than ${limits.outputBytes} bytes.`);
  if (ran.exitCode === null) throw new Error(`${tool.name} was stopped by a signal.`);
  return {
    exitCode: ran.exitCode,
    durationMs: Math.round(performance.now() - started),
    bytes: ran.stdoutBytes,
    stderrTail: stage?.discardStderr ? "" : redactAgentText(ran.stderr).slice(-8192),
  };
}
