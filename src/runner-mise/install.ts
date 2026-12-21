import { journalCaught } from "../journal";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

import { LockWaitTimeoutError, withFileLock } from "./lock";

/* Why: The runner package's own executables: its Bun, mise, and the provider launchers. Paws
 * starts them by absolute path. Tasks never get this folder on `PATH`, so a repo's Bun comes from
 * mise.
 */
export const RUNNER_BIN_DIR = "/opt/paws-runner/bin";
export const RUNNER_MISE_PATH = `${RUNNER_BIN_DIR}/mise`;
export const AGENT_BIN_DIR = "/opt/paws-runner/agent-bin";

export const RUNTIME_INSTALL_TIMEOUT_MS = 10 * 60_000;

export type InstallRuntime = { tool: string; version: string };

export function runnerMiseDirectories(home: string): { dataDir: string; cacheDir: string } {
  return {
    dataDir: join(home, ".local", "share", "mise"),
    cacheDir: join(home, ".cache", "mise"),
  };
}

export type RuntimeInstallResult =
  | {
      ok: true;
      durationMs: number;
      installed: InstallRuntime[];
      binPaths: string[];
    }
  | {
      ok: false;
      durationMs: number;
      runtime: InstallRuntime;
      stage: RuntimeInstallStage;
      message: string;
    };

type RuntimeInstallStage = "lock" | "install" | "bin-paths" | "where";

export interface InstallRuntimesOptions {
  runtimes: readonly InstallRuntime[];
  home: string;
  mise?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  notice?: (text: string) => void;
}

const OUTPUT_TAIL = 4_096;

export async function installRuntimes(
  options: InstallRuntimesOptions,
): Promise<RuntimeInstallResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? RUNTIME_INSTALL_TIMEOUT_MS;
  const first = options.runtimes[0];
  if (!first) return { ok: true, durationMs: 0, installed: [], binPaths: [] };
  const { dataDir, cacheDir } = runnerMiseDirectories(options.home);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  try {
    return await withFileLock(
      join(dataDir, ".paws-install.lock"),
      {
        waitMs: timeoutMs,
        signal: options.signal,
        onWait: () =>
          options.notice?.(
            "Waiting for another task on this runner to finish installing runtimes.",
          ),
      },
      () => installLocked(options, { dataDir, cacheDir, timeoutMs, started }),
    );
  } catch (error) {
    if (!(error instanceof LockWaitTimeoutError)) throw error;
    journalCaught(error, "install.installRuntimes.withFileLock", null);
    return {
      ok: false,
      durationMs: Date.now() - started,
      runtime: first,
      stage: "lock",
      message: `Paws could not install the runtime ${label(first)}: another task's install held the runner's mise lock for more than ${duration(timeoutMs)}.`,
    };
  }
}

async function installLocked(
  options: InstallRuntimesOptions,
  context: { dataDir: string; cacheDir: string; timeoutMs: number; started: number },
): Promise<RuntimeInstallResult> {
  const scratch = mkdtempSync(join(tmpdir(), "paws-mise-"));
  try {
    const configDir = join(scratch, "config");
    mkdirSync(configDir, { mode: 0o700 });
    const base = "/opt/paws-runner/bin:/usr/local/bin:/usr/bin:/bin";
    const env: Record<string, string> = {
      PATH: base,
      HOME: options.home,
      TMPDIR: scratch,
      MISE_DATA_DIR: context.dataDir,
      MISE_CACHE_DIR: context.cacheDir,
      MISE_CONFIG_DIR: configDir,
      MISE_GLOBAL_CONFIG_FILE: join(configDir, "config.toml"),
      MISE_SYSTEM_CONFIG_FILE: join(configDir, "system.toml"),
      MISE_TRUSTED_CONFIG_PATHS: "",
      MISE_CEILING_PATHS: scratch,
      MISE_YES: "1",
      MISE_COLOR: "0",
    };
    const installStarted = Date.now();
    const deadline = installStarted + context.timeoutMs;
    const installed: InstallRuntime[] = [];
    const binPaths: string[] = [];
    const cachePath = join(context.dataDir, BIN_PATHS_CACHE);
    const cache = readBinPathsCache(cachePath);
    const mise = (args: string[]) =>
      runMise(options.mise ?? RUNNER_MISE_PATH, args, {
        env,
        cwd: scratch,
        timeoutMs: Math.max(0, deadline - Date.now()),
        signal: options.signal,
      });
    const fail = (runtime: InstallRuntime, stage: RuntimeInstallStage, message: string) => ({
      ok: false as const,
      durationMs: Date.now() - context.started,
      runtime,
      stage,
      message,
    });
    const stopped = (runtime: InstallRuntime, stage: RuntimeInstallStage) =>
      fail(
        runtime,
        stage,
        stage === "install"
          ? `Paws stopped installing the runtime ${label(runtime)}: the install ran for more than ${duration(context.timeoutMs)}.`
          : `Paws stopped installing the runtime ${label(runtime)}: mise ${stage} was still running when the install passed ${duration(context.timeoutMs)}.`,
      );
    const lost = (runtime: InstallRuntime, stage: RuntimeInstallStage, detail: string) =>
      fail(
        runtime,
        stage,
        `Paws could not find the installed runtime ${label(runtime)}: ${detail}`,
      );
    for (const runtime of options.runtimes) {
      options.signal?.throwIfAborted();
      const cached = exactPin(runtime.version) ? cache.get(label(runtime)) : undefined;
      if (cached && verifiedBinPaths(cached) === null) {
        installed.push(runtime);
        binPaths.push(...cached);
        env.PATH = [...binPaths, base].join(delimiter);
        continue;
      }
      const outcome = await mise(["install", label(runtime)]);
      if (outcome.kind === "timeout") return stopped(runtime, "install");
      if (outcome.kind === "failed")
        return fail(
          runtime,
          "install",
          `Paws could not install the runtime ${label(runtime)}: ${outcome.detail}`,
        );
      const reported = await mise(["bin-paths", label(runtime)]);
      if (reported.kind === "timeout") return stopped(runtime, "bin-paths");
      let found: string[];
      if (reported.kind === "ok") {
        found = reported.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const problem = verifiedBinPaths(found);
        if (problem !== null) return lost(runtime, "bin-paths", `mise bin-paths ${problem}.`);
      } else if (UNSUPPORTED_COMMAND.test(reported.output)) {
        const where = await mise(["where", label(runtime)]);
        if (where.kind === "timeout") return stopped(runtime, "where");
        if (where.kind === "failed") return lost(runtime, "where", where.detail);
        const dir = where.stdout.trim();
        if (!usablePath(dir)) return lost(runtime, "where", "mise where printed no usable path.");
        found = [join(dir, "bin")];
        if (verifiedBinPaths(found) !== null)
          return lost(runtime, "where", `${found[0]} is not a folder.`);
      } else {
        return lost(runtime, "bin-paths", reported.detail);
      }
      installed.push(runtime);
      binPaths.push(...found);
      if (exactPin(runtime.version)) {
        cache.set(label(runtime), found);
        writeBinPathsCache(cachePath, cache);
      }
      env.PATH = [...binPaths, base].join(delimiter);
    }
    return { ok: true, durationMs: Date.now() - context.started, installed, binPaths };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const UNSUPPORTED_COMMAND = /unrecognized subcommand|unknown command/i;

const BIN_PATHS_CACHE = ".paws-bin-paths.json";

function exactPin(version: string): boolean {
  return /\d+\.\d+\.\d+/.test(version);
}

function usablePath(path: string): boolean {
  return isAbsolute(path) && !path.includes("\n") && !path.includes(delimiter);
}

function verifiedBinPaths(paths: readonly string[]): string | null {
  if (!paths.length) return "printed no path";
  if (!paths.every(usablePath)) return "printed an unusable path";
  if (!paths.some(isDirectory)) return "printed no folder that exists";
  return null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readBinPathsCache(path: string): Map<string, string[]> {
  const cache = new Map<string, string[]>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      journalCaught(error, "install.readBinPathsCache", null, "an unreadable cache is rebuilt");
    return cache;
  }
  if (!parsed || typeof parsed !== "object") return cache;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>))
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
      cache.set(key, value as string[]);
  return cache;
}

function writeBinPathsCache(path: string, cache: ReadonlyMap<string, string[]>): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(cache)), { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    journalCaught(error, "install.writeBinPathsCache", null, "the next run looks the paths up");
    rmSync(temporary, { force: true });
  }
}

type MiseOutcome =
  | { kind: "ok"; stdout: string }
  | { kind: "timeout" }
  | { kind: "failed"; detail: string; output: string };

function runMise(
  command: string,
  args: string[],
  options: { env: Record<string, string>; cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<MiseOutcome> {
  return new Promise((resolve, reject) => {
    let output = "";
    let stdout = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      env: options.env,
      cwd: options.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
      collect(chunk);
    });
    child.stderr.on("data", collect);
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch (caughtError1) {
        journalCaught(caughtError1, "install.runMise.kill", null, "process may have exited");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, options.timeoutMs);
    const onAbort = () => killGroup();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (outcome: MiseOutcome | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) reject(options.signal.reason);
      else if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    child.once("error", (error) =>
      finish({ kind: "failed", detail: `mise did not start (${error.message}).`, output: "" }),
    );
    child.once("close", (code, signal) => {
      if (timedOut) return finish({ kind: "timeout" });
      if (code === 0) return finish({ kind: "ok", stdout });
      const last = lastLine(output);
      finish({
        kind: "failed",
        detail: `mise exited with ${signal ? `signal ${signal}` : `code ${code}`}${last ? `: ${last}` : "."}`,
        output,
      });
    });
  });
}

function lastLine(output: string): string {
  const lines = output
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.at(-1) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function label(runtime: InstallRuntime): string {
  return `${runtime.tool}@${runtime.version}`;
}

function duration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} minutes`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000} seconds`;
  return `${ms} ms`;
}

/* Why: `path` with `binPaths` in front, so a runtime the task asked for wins over the system one.
 * With no bin paths, `path` comes back unchanged.
 */
export function withoutRunnerBin(path: string | undefined, bin: string = RUNNER_BIN_DIR): string {
  return (path ?? "")
    .split(delimiter)
    .filter((entry) => entry.length > 0 && entry.replace(/\/+$/, "") !== bin)
    .join(delimiter);
}

export function withAgentBin(path: string | undefined, bin: string = AGENT_BIN_DIR): string {
  return [
    ...(path ?? "")
      .split(delimiter)
      .filter((entry) => entry.length > 0 && entry.replace(/\/+$/, "") !== bin),
    bin,
  ].join(delimiter);
}

export function prependRuntimePath(binPaths: readonly string[], path: string | undefined): string {
  if (!binPaths.length) return path ?? "";
  return [...binPaths, ...(path ? [path] : [])].join(delimiter);
}
