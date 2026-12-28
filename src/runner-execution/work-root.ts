import * as fs from "node:fs";
import { closeSync, constants, lstatSync, openSync, readdirSync } from "node:fs";
import { statfsSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { journal, journalCaught } from "../journal";
import { removeRunnerTreeSteps } from "./accounts";
import { AGENT_DOCKER_SOCKET, agentDockerEnv } from "./supervisor";

export const RUNNER_WORK_ROOT = "/var/lib/paws-agent/work";
export const RUNNER_WORK_SWEEP_EVERY_MS = 3_600_000;
const CHECKOUT_IDLE_MS = 24 * 3_600_000;
const RUN_STATE_IDLE_MS = 3 * CHECKOUT_IDLE_MS;
const RUN_STATE_SWEEP_LIMIT = 5_000;
const PACE_ENTRIES = 1_000;
const CACHE_TRIM_BELOW_FREE = 0.25;
const CACHE_TRIM_LIMIT = 100_000;
const DOCKER_PRUNE_MS = 140_000;
const AGENT_CACHES = ["go-build", "golangci-lint"];
const RUN_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXECUTION_FOLDER = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function rootFreeShare(): number {
  const disk = statfsSync("/");
  return Number(disk.bavail) / Number(disk.blocks);
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";
const unreadable = (error: unknown) => ["ENOENT", "EACCES"].includes(errorCode(error));

function stat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (unreadable(error)) return undefined;
    throw error;
  }
}

function list(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (error) {
    if (unreadable(error)) return [];
    throw error;
  }
}

export function* measureSteps(path: string): Generator<void, { bytes: number; newest: number }> {
  let bytes = 0;
  let newest = 0;
  const pending = [path];
  while (pending.length) {
    const entry = pending.pop()!;
    const info = stat(entry);
    if (!info) continue;
    bytes += info.size;
    newest = Math.max(newest, info.mtimeMs);
    if (info.isDirectory()) for (const name of list(entry)) pending.push(join(entry, name));
    yield;
  }
  return { bytes, newest };
}

export async function paced<T>(
  steps: Generator<void | number, T>,
  stop: () => boolean,
  onRemove?: (size: number) => void,
): Promise<T | undefined> {
  for (let count = 1; ; count++) {
    const next = steps.next();
    if (next.done) return next.value;
    if (next.value !== undefined) onRemove?.(next.value);
    if (count % PACE_ENTRIES) continue;
    await yieldToLoop();
    if (stop()) return undefined;
  }
}

function openRunStates(workRoot: string): number | undefined {
  const open = (path: string) => {
    try {
      return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if (unreadable(error) || ["ELOOP", "ENOTDIR"].includes(errorCode(error))) return undefined;
      throw error;
    }
  };
  const paws = open(join(workRoot, ".paws"));
  if (paws === undefined) return undefined;
  try {
    return open(`/proc/self/fd/${paws}/runs`);
  } finally {
    closeSync(paws);
  }
}

type CacheTrim = { bytes: number; files: number; failures: number };

export function* trimAgentCache(
  home: string,
  cache: string,
  now: number,
): Generator<void, CacheTrim> {
  const counts = { bytes: 0, files: 0, failures: 0 };
  const top = fs.lstatSync(join(home, ".cache", cache), { throwIfNoEntry: false });
  if (!AGENT_CACHES.includes(cache) || !top?.isDirectory()) return counts;
  let seen = 0;
  function* visit(dir: string): Generator<void, boolean> {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      counts.failures++;
      return false;
    }
    let kept = 0;
    for (const name of names) {
      if (++seen > CACHE_TRIM_LIMIT) return false;
      yield;
      const path = join(dir, name);
      const info = fs.lstatSync(path, { throwIfNoEntry: false });
      if (!info) continue;
      const old = info.isFile() && info.mtimeMs < now - CHECKOUT_IDLE_MS;
      if (!old && !(info.isDirectory() && info.dev === top!.dev && (yield* visit(path)))) {
        kept++;
        continue;
      }
      try {
        if (old) fs.unlinkSync(path);
        else fs.rmdirSync(path);
      } catch {
        counts.failures++;
        kept++;
        continue;
      }
      if (!old) continue;
      counts.files++;
      counts.bytes += info.nlink > 1 ? 0 : info.blocks * 512;
    }
    return kept === 0;
  }
  yield* visit(join(home, ".cache", cache));
  return counts;
}

const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

export function* removeCheckout(root: string, name: string): Generator<number, void> {
  if (!(RUN_FOLDER.test(name) || EXECUTION_FOLDER.test(name)) || fs.realpathSync(root) !== root)
    throw new Error("Invalid checkout folder");
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const parent = fs.openSync(root, flags);
  const pathOnly = 0o10000000; // Why: Linux O_PATH can open a directory before its mode is repaired.
  const dev = fs.fstatSync(parent).dev;
  function* remove(path: string, top = false): Generator<number, void> {
    const info = fs.lstatSync(path);
    if (info.dev !== dev) throw new Error("Checkout removal cannot cross filesystems");
    if (top && !info.isDirectory()) throw new Error("Checkout must be a directory");
    if (!info.isDirectory()) {
      fs.unlinkSync(path);
    } else {
      const fd = fs.openSync(path, pathOnly | flags);
      try {
        const opened = fs.fstatSync(fd);
        if (opened.dev !== dev || opened.ino !== info.ino) throw new Error("Checkout changed");
        if (opened.uid === process.getuid?.()) fs.chmodSync(fdPath(fd), 0o700);
        for (const child of fs.readdirSync(fdPath(fd))) yield* remove(join(fdPath(fd), child));
      } finally {
        fs.closeSync(fd);
      }
      fs.rmdirSync(path);
    }
    yield info.size;
  }
  try {
    yield* remove(join(fdPath(parent), name), true);
  } finally {
    fs.closeSync(parent);
  }
}

async function docker(argv: string[]): Promise<{ status: number | null; stdout: string }> {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: DOCKER_PRUNE_MS,
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/nonexistent" },
  });
  const stdout = await new Response(child.stdout).text();
  return { status: await child.exited, stdout };
}

export async function pruneAgentDocker(run?: typeof docker) {
  let bytes = 0;
  let failures = 0;
  if (!run && !agentDockerEnv().DOCKER_HOST) return { bytes, failures };
  for (const target of ["builder", "image"]) {
    const argv = ["/usr/bin/docker", "--host", `unix://${AGENT_DOCKER_SOCKET}`, target];
    const result = await (run ?? docker)(argv.concat("prune", "-af", "--filter", "until=24h"));
    const reclaimed = /^(?:Total reclaimed space|Total):\s*([\d.]+)\s*([kKMGTPE]?B)/m.exec(
      result.stdout,
    );
    if (reclaimed) {
      const power = ["B", "KB", "MB", "GB", "TB", "PB", "EB"].indexOf(reclaimed[2]!.toUpperCase());
      bytes += Math.round(Number(reclaimed[1]) * 1000 ** power);
    }
    if (result.status !== 0) failures++;
  }
  return { bytes, failures };
}

export function createRunnerWorkCleaner(options: {
  workRoot: string;
  holds: () => ReadonlySet<string>;
  now?: () => number;
  signal?: AbortSignal;
  freeShare?: () => number;
  docker?: { prune: () => Promise<{ bytes: number; failures: number }>; stamp: string };
}) {
  const now = options.now ?? Date.now;
  const queue = new Set<string>();
  const failed = new Set<string>();
  const collecting = new Set<string>();
  const stuck = new Map<string, string>();
  let draining: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;
  let removed = 0;
  let removedBytes = 0;
  let failures = 0;

  async function collect(
    name: string,
    reason: string,
    idleBefore?: number,
    runStates?: string,
    inner = "",
  ): Promise<boolean> {
    const key = runStates ? `.paws/runs/${join(name, inner)}` : name;
    const path = join(runStates ?? options.workRoot, name, inner);
    if (name.startsWith(".") || name.includes("/") || collecting.has(key)) return false;
    const stop = () => options.signal?.aborted === true || options.holds().has(name);
    if (stop()) return false;
    collecting.add(key);
    try {
      if (!stat(path)?.isDirectory()) return false;
      const measured = await paced(measureSteps(path), stop);
      if (!measured || (idleBefore !== undefined && measured.newest >= idleBefore) || stop())
        return false;
      const deletion = runStates
        ? removeRunnerTreeSteps(path)
        : removeCheckout(options.workRoot, name);
      let bytes = runStates ? measured.bytes : 0;
      try {
        await paced(deletion, stop, (size) => (bytes += size));
        if (stop()) return false;
      } finally {
        deletion.return(undefined);
      }
      failed.delete(key);
      removed++;
      removedBytes += bytes;
      journal(`runner work root removed name=${key} reason=${reason} bytes=${bytes}`);
      return true;
    } catch (error) {
      failed.add(key);
      failures++;
      journalCaught(error, "runner-execution.workRoot.remove", null);
      return true;
    } finally {
      collecting.delete(key);
    }
  }

  async function trimCaches(): Promise<void> {
    const stop = () => options.signal?.aborted === true;
    if (stop() || (options.freeShare ?? rootFreeShare)() >= CACHE_TRIM_BELOW_FREE) return;
    const home = dirname(options.workRoot);
    for (const cache of AGENT_CACHES) {
      const result = await paced(trimAgentCache(home, cache, now()), stop);
      if (!result) return;
      const path = join(home, ".cache", cache);
      journal(
        `runner cache trimmed path=${path} files=${result.files} bytes=${result.bytes} failed=${result.failures}`,
      );
    }
  }

  async function drain(): Promise<void> {
    for (const name of queue) {
      queue.delete(name);
      await yieldToLoop();
      if (options.signal?.aborted) return;
      await collect(name, "finished");
    }
  }

  async function walk(): Promise<void> {
    [removed, removedBytes, failures] = [0, 0, 0];
    for (const name of list(options.workRoot)) {
      const run = RUN_FOLDER.test(name);
      if (!run && !EXECUTION_FOLDER.test(name)) continue;
      await yieldToLoop();
      if (options.signal?.aborted) return;
      await collect(name, "sweep", run ? now() - CHECKOUT_IDLE_MS : undefined);
    }
    const runs = openRunStates(options.workRoot);
    try {
      let attempted = 0;
      for (const name of runs === undefined ? [] : list(`/proc/self/fd/${runs}`)) {
        if (attempted >= RUN_STATE_SWEEP_LIMIT) break;
        if (!EXECUTION_FOLDER.test(name) && !RUN_FOLDER.test(name)) continue;
        const info = stat(`/proc/self/fd/${runs}/${name}`);
        if (!info) continue;
        const changed = `${info.ctimeMs}:${info.mode}:${info.uid}:${info.gid}`;
        if (stuck.get(name) === changed) continue;
        stuck.delete(name);
        await yieldToLoop();
        if (options.signal?.aborted) return;
        const idleBefore = now() - RUN_STATE_IDLE_MS;
        if (!(await collect(name, "sweep", idleBefore, `/proc/self/fd/${runs}`))) {
          await collect(name, "ended", undefined, `/proc/self/fd/${runs}`, "tmp");
          continue;
        }
        attempted++;
        if (failed.delete(`.paws/runs/${name}`)) stuck.set(name, changed);
      }
    } finally {
      if (runs !== undefined) closeSync(runs);
    }
    try {
      await trimCaches();
    } catch (error) {
      failures++;
      journalCaught(error, "runner-execution.workRoot.cache", null);
    }
    let dockerBytes = 0;
    const prune = options.docker;
    if (prune && !options.signal?.aborted) {
      try {
        const last = stat(prune.stamp);
        if (!last || now() - last.mtimeMs >= CHECKOUT_IDLE_MS) {
          writeFileSync(prune.stamp, "");
          const at = new Date(now());
          utimesSync(prune.stamp, at, at);
          const result = await prune.prune();
          dockerBytes = result.bytes;
          failures += result.failures;
        }
      } catch (error) {
        failures++;
        journalCaught(error, "runner-execution.workRoot.docker", null);
      }
    }
    journal(
      `runner work root swept removed=${removed} bytes=${removedBytes} failed=${failures} docker_reclaimed_bytes=${dockerBytes}`,
    );
  }

  return {
    released(runIds: readonly string[]): Promise<void> {
      for (const id of runIds) if (!failed.has(id)) queue.add(id);
      return (draining ??= drain().finally(() => {
        draining = undefined;
      }));
    },
    sweep(): Promise<void> {
      return (sweeping ??= walk().finally(() => {
        sweeping = undefined;
      }));
    },
  };
}
export type RunnerWorkCleaner = ReturnType<typeof createRunnerWorkCleaner>;
