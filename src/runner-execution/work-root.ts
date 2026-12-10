import { chmodSync, closeSync, constants, lstatSync, openSync, readdirSync } from "node:fs";
import { statfsSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { journal, journalCaught } from "../journal";
import { AGENT_CACHES, EXECUTION_FOLDER, RUN_FOLDER, removeSweepRoot } from "./agent-sweep";
import { removeRunnerTreeSteps } from "./accounts";

export const RUNNER_WORK_SWEEP_EVERY_MS = 3_600_000;
const CHECKOUT_IDLE_MS = 24 * 3_600_000;
const RUN_STATE_IDLE_MS = 3 * CHECKOUT_IDLE_MS;
const RUN_STATE_SWEEP_LIMIT = 5_000;
const PACE_ENTRIES = 1_000;
const CACHE_TRIM_BELOW_FREE = 0.25;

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

export function openRunnerCheckoutToGroup(path: string): void {
  const self = process.getuid?.();
  const visit = (folder: string) => {
    const info = stat(folder);
    if (!info?.isDirectory()) return;
    if (info.uid === self && (info.mode & 0o070) !== 0o070)
      chmodSync(folder, (info.mode & 0o7777) | 0o070);
    for (const name of list(folder)) visit(join(folder, name));
  };
  try {
    visit(path);
  } catch (error) {
    journalCaught(error, "runner-execution.openRunnerCheckoutToGroup", null);
  }
}

export function openRunnerRunStatesToGroup(workRoot: string): void {
  const self = process.getuid?.();
  try {
    const runs = openRunStates(workRoot);
    if (runs === undefined) return;
    try {
      for (const name of list(`/proc/self/fd/${runs}`)) {
        if (!EXECUTION_FOLDER.test(name) && !RUN_FOLDER.test(name)) continue;
        const info = stat(`/proc/self/fd/${runs}/${name}`);
        if (info?.isDirectory() && info.uid === self && (info.mode & 0o070) !== 0o070)
          openRunnerCheckoutToGroup(`/proc/self/fd/${runs}/${name}`);
      }
    } finally {
      closeSync(runs);
    }
  } catch (error) {
    journalCaught(error, "runner-execution.openRunnerRunStatesToGroup", null);
  }
}

export function createRunnerWorkCleaner(options: {
  workRoot: string;
  holds: () => ReadonlySet<string>;
  now?: () => number;
  signal?: AbortSignal;
  freeShare?: () => number;
  agentSweep?: {
    remove: (name: string, stop: () => boolean) => Promise<number | undefined>;
    trim?: (
      cache: string,
      stop: () => boolean,
    ) => Promise<{ bytes: number; files: number; failures: number } | undefined>;
    docker: () => Promise<{ bytes: number; failures: number }>;
    stamp: string;
  };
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
      const agent = runStates ? undefined : options.agentSweep;
      const deletion = agent
        ? removeSweepRoot(options.workRoot, name, 0o770)
        : removeRunnerTreeSteps(path);
      let bytes = agent ? 0 : measured.bytes;
      try {
        await paced(deletion, stop, (size) => (bytes += size));
        if (stop()) return false;
      } catch (error) {
        if (!agent || stop() || !["EACCES", "EPERM"].includes(errorCode(error))) throw error;
        const swept = await agent.remove(name, stop);
        if (swept === undefined) return false;
        bytes += swept;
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
    const trim = options.agentSweep?.trim;
    if (!trim) return journal("runner cache trim skipped reason=no_agent_sweep");
    for (const cache of AGENT_CACHES) {
      const result = await trim(cache, stop);
      if (!result) return;
      const path = join(dirname(options.workRoot), ".cache", cache);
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
    const agent = options.agentSweep;
    if (agent && !options.signal?.aborted) {
      try {
        const last = stat(agent.stamp);
        if (!last || now() - last.mtimeMs >= CHECKOUT_IDLE_MS) {
          writeFileSync(agent.stamp, "");
          const at = new Date(now());
          utimesSync(agent.stamp, at, at);
          const result = await agent.docker();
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
