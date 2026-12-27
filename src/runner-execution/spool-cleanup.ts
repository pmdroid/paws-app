import { closeSync, rmSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { journal, journalCaught } from "../journal";
import { removeRunnerTreeSteps } from "./accounts";
import { removeAgentLog } from "./agent-unit";
import { ExecutionIdSchema } from "./jobs";
import { secretPath, openRoot, type RunnerSpool } from "./spool";
import { measureSteps, paced } from "./work-root";

const JOB_IDLE_MS = 24 * 3_600_000;

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function removeRunnerJob(spool: RunnerSpool, executionId: string): void {
  ExecutionIdSchema.parse(executionId);
  if (process.getuid?.() !== spool.runnerUid) throw new Error("Only the runner may remove jobs");
  const root = openRoot(spool);
  try {
    if (present("/run/paws-runner/agent/" + executionId + ".secrets"))
      rmSync(dirname(secretPath(executionId)), { recursive: true, force: true });
    const path = `/proc/self/fd/${root}/${executionId}`;
    if (present(path)) for (const _ of removeRunnerTreeSteps(path));
  } finally {
    closeSync(root);
  }
}

export function createRunnerSpoolCleaner(options: {
  spool: RunnerSpool;
  holds: () => ReadonlySet<string>;
  agentLogs?: string;
  now?: () => number;
  signal?: AbortSignal;
}) {
  const now = options.now ?? Date.now;
  const named = new Set<string>();
  let sweeping: Promise<void> | undefined;

  function sweepLogs(root: string): void {
    let [removed, failed] = [0, 0];
    let names: string[];
    try {
      names = readdirSync(root);
    } catch (error) {
      journalCaught(error, "runner-execution.spool.sweepLogs.readdir", null);
      return;
    }
    for (const name of names) {
      const id = name.slice(0, -4);
      if (!name.endsWith(".log") || !ExecutionIdSchema.safeParse(id).success) continue;
      if (options.holds().has(id)) continue;
      try {
        const stats = lstatSync(join(root, name));
        if (!stats.isFile() || stats.mtimeMs >= now() - JOB_IDLE_MS) continue;
        removeAgentLog(root, id);
        removed++;
      } catch (error) {
        failed++;
        journalCaught(error, "runner-execution.spool.sweepLogs", null);
      }
    }
    journal(`runner agent logs swept removed=${removed} failed=${failed}`);
  }

  async function walk(): Promise<void> {
    if (options.agentLogs) sweepLogs(options.agentLogs);
    let [removed, bytes, failed] = [0, 0, 0];
    const aborted = () => options.signal?.aborted === true;
    const root = openRoot(options.spool);
    try {
      for (const name of readdirSync(`/proc/self/fd/${root}`)) {
        if (!ExecutionIdSchema.safeParse(name).success) {
          if (!named.has(name)) journal(`runner spool kept unknown name=${JSON.stringify(name)}`);
          named.add(name);
          continue;
        }
        await yieldToLoop();
        if (aborted()) break;
        const held = () => aborted() || options.holds().has(name);
        if (held()) continue;
        const path = `/proc/self/fd/${root}/${name}`;
        try {
          const measured = await paced(measureSteps(path), held);
          if (!measured || measured.newest >= now() - JOB_IDLE_MS || held()) continue;
          const done = await paced(
            (function* () {
              yield* removeRunnerTreeSteps(path);
              return true;
            })(),
            aborted,
          );
          if (!done) break;
          removed++;
          bytes += measured.bytes;
        } catch (error) {
          failed++;
          journalCaught(error, "runner-execution.spool.sweep", null);
        }
      }
    } finally {
      closeSync(root);
    }
    journal(`runner spool swept removed=${removed} bytes=${bytes} failed=${failed}`);
  }

  return {
    sweep(): Promise<void> {
      return (sweeping ??= walk().finally(() => {
        sweeping = undefined;
      }));
    },
  };
}
