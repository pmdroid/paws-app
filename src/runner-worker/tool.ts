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
import { RUNNER_TOOL_LIMITS, redactAgentText, type RunnerTool } from "../runner-protocol";
import { executableFromArchive, toolError, validateToolOutput } from "./tool-safety";
import { EGRESS_LAUNCHER, openToolEgress } from "./tool-egress";
import { sealedCheckCommand, type SealedLaunchFile } from "./sealed-launch";
import { trustedCheckInstall } from "./isolated-guest";

const REDIRECTS = 5;
const DOWNLOAD_MS = 300_000;
const STDERR_TAIL_BYTES = 4_096;

export type ToolTransport = {
  // Security: Test-only injection; command data cannot set runner host identity.
  dedicatedIssueVm?: () => boolean;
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
      throw toolError("download", `The tool address ${host} is not on the public internet.`);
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

type Download = Pick<RunnerTool, "name" | "url" | "sha256">;

async function download(
  tool: Download,
  transport: ToolTransport,
  limit: number,
  outer: AbortSignal,
): Promise<Buffer> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(DOWNLOAD_MS)]);
  const response = await open(tool.url, transport, signal);
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw toolError("download", `Downloading ${tool.name} failed: HTTP ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw toolError("size_limit", `${tool.name} is larger than ${limit} bytes.`);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  const bytes = Buffer.concat(chunks, size);
  if (digest(bytes) !== tool.sha256)
    throw toolError("checksum", `${tool.name} does not match its checksum and was not run.`);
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

/* Invariant: Returns bytes that match the checksum. Other work on this runner can write to the
 * store, so a caller uses these bytes or checks the file again as it reads it.
 */
export async function keptDownload(
  tool: Download,
  options: { store: string; limit: number; signal: AbortSignal } & ToolTransport,
): Promise<{ path: string; bytes: Buffer }> {
  mkdirSync(options.store, { recursive: true, mode: 0o700 });
  const path = join(options.store, tool.sha256);
  const kept = stored(path, tool.sha256, options.limit);
  if (kept) return { path, bytes: kept };
  const bytes = await download(tool, options, options.limit, options.signal);
  const pending = `${path}.${randomUUID()}`;
  try {
    writeFileSync(pending, bytes, { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
  return { path, bytes };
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
    throw toolError("download", "This check tool has no download for the runner architecture.");
  const chosen = stage?.downloads[platform as "x64" | "arm64"];
  const tool = { ...input.tool, ...(chosen ?? {}) };
  if (stage) {
    try {
      trustedCheckInstall("/usr/bin/python3");
      trustedCheckInstall("/usr/bin/bwrap");
    } catch {
      throw toolError("sandbox", "The check tool could not start in its isolated environment.");
    }
    for (const path of stage.refuseCandidateFiles ?? []) {
      try {
        lstatSync(join(input.cwd, path));
        throw toolError(
          "configuration",
          "The checkout contains a scanner configuration not allowed by this check.",
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  const limits = input.limits ?? RUNNER_TOOL_LIMITS;
  let { bytes: program } = await keptDownload(tool, { ...input, limit: limits.toolBytes });
  // Security: Other work on this runner can write to the store, so the checked bytes run from this execution's own folder.
  if (chosen?.archiveMember)
    program = executableFromArchive(program, chosen.archiveMember, limits.toolBytes);
  const executable = join(input.temporary, stage ? ".program" : tool.name);
  writeFileSync(executable, program, { flag: "wx", mode: 0o700 });
  const home = join(input.temporary, ".home");
  mkdirSync(home, { mode: 0o700 });
  const toolDir = join(input.temporary, "config");
  const sealed: SealedLaunchFile[] = [
    {
      source: executable,
      dest: "/tool/bin/" + tool.name,
      sha256: digest(program),
      sizeBytes: program.byteLength,
      mode: "0555",
    },
  ];
  if (stage) {
    mkdirSync(toolDir, { mode: 0o700 });
    for (const file of stage.trustedFiles ?? []) {
      const source = join(toolDir, file.path);
      const bytes = Buffer.from(file.content);
      writeFileSync(source, bytes, { flag: "wx", mode: 0o400 });
      sealed.push({
        source,
        dest: "/tool/config/" + file.path,
        sha256: digest(bytes),
        sizeBytes: bytes.byteLength,
        mode: "0400",
      });
    }
  }
  // Security: Prevent access to other host accounts; unavailable user namespaces block checks.
  const launcher = join(input.temporary, "https.py");
  if (stage?.httpsHosts?.length) {
    const bytes = Buffer.from(EGRESS_LAUNCHER);
    writeFileSync(launcher, bytes, { flag: "wx", mode: 0o400 });
    sealed.push({
      source: launcher,
      dest: "/tool/https.py",
      sha256: digest(bytes),
      sizeBytes: bytes.byteLength,
      mode: "0400",
    });
  }
  const egress = stage?.httpsHosts?.length
    ? await openToolEgress(stage.httpsHosts, signal)
    : undefined;
  const started = performance.now();
  let ran: Awaited<ReturnType<typeof spawnArgv>>;
  try {
    const isolated = stage
      ? sealedCheckCommand(
          [
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--clearenv",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            ...["/usr", "/lib", "/lib64", "/bin", "/etc/ssl/certs", "/etc/pki/tls/certs"].flatMap(
              (path) => (existsSync(path) ? ["--ro-bind", path, path] : []),
            ),
            "--ro-bind",
            input.cwd,
            "/repo",
            "--tmpfs",
            "/tool",
            "--dir",
            "/tool/.home",
            "--dir",
            "/tool/config",
            "--dir",
            "/tool/bin",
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
            ...(egress ? ["--ro-bind", egress.directory, "/proxy"] : []),
          ],
          [
            ...(egress ? ["/usr/bin/python3", "-I", "/tool/https.py"] : []),
            "/tool/bin/" + tool.name,
            ...tool.args.map((arg) => arg.replaceAll("${toolDir}", "/tool/config")),
          ],
          sealed,
        )
      : [executable, ...tool.args];
    ran = await spawnArgv(
      isolated,
      input.cwd,
      // Security: Nothing is inherited from the worker, so no credential can reach the tool.
      {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        HOME: home,
        TMPDIR: input.temporary,
      },
      tool.timeoutSeconds,
      undefined,
      limits.outputBytes + 1,
      { signal, stderrTailBytes: STDERR_TAIL_BYTES },
    );
  } finally {
    egress?.close();
  }
  signal.throwIfAborted();
  if (egress?.failed())
    throw toolError(
      "https_destination",
      "The check tool could not reach an approved HTTPS destination.",
    );
  if (
    !ran.started ||
    (stage && (ran.stderr.startsWith("bwrap:") || ran.stderr.startsWith("paws sealed launch:")))
  )
    throw toolError("sandbox", `${tool.name} could not start in its isolated environment.`);
  if (ran.timedOut)
    throw toolError("timed_out", `${tool.name} ran longer than ${tool.timeoutSeconds} seconds.`);
  if (ran.stdoutBytes.length > limits.outputBytes)
    throw toolError("size_limit", `${tool.name} wrote more than ${limits.outputBytes} bytes.`);
  if (ran.exitCode === null) throw new Error(`${tool.name} was stopped by a signal.`);
  return {
    exitCode: ran.exitCode,
    durationMs: Math.round(performance.now() - started),
    bytes: validateToolOutput(ran.stdoutBytes, stage?.outputJsonFields),
    stderrTail: stage?.discardStderr ? "" : redactAgentText(ran.stderr).slice(-8192),
  };
}
