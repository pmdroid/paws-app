import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { EXECUTION_TAG_ENV } from "../process";
import {
  executionPrefix,
  listExecutionProcesses,
  onTmpfs,
  RUNNER_ACCOUNT_HOMES,
  startTime,
} from "../runner-execution";
import { withFileLock } from "../runner-mise";
import { agentRunner } from "../plugins";

export const fullMessage = (label: string) =>
  `The shared 256 MiB temporary storage on this issue VM is full. ${label} cannot start a fresh turn.`;
export class SessionStorageFull extends Error {}
const RESERVE = 16 * 1024 * 1024;
const folderName = /^(\d+)-(\d+)-([a-f0-9]{16})-([0-7][0-9A-HJKMNP-TV-Z]{25})-[A-Za-z0-9]+$/;
const available = (root: string) => {
  const fs = statfsSync(root);
  return fs.bavail * fs.bsize;
};

export function storageFull(error: unknown) {
  return (
    error instanceof Error && /ENOSPC|SQLITE_FULL|disk is full|no space left/i.test(error.message)
  );
}

function exclusive<T>(root: string, body: () => Promise<T>) {
  return withFileLock(root, { directory: true, waitMs: 120_000 }, body);
}

function live(scope: string, id: string) {
  return listExecutionProcesses(scope).some((p) => p.executionId === id);
}

/* Why: An agent that keeps its sign-in and sessions in one database gets a folder in memory for every turn. */
export async function prepareTurnStorage(
  agentHome: string,
  agent: string,
  id: string,
  create: boolean,
  free = available,
) {
  const side = agentRunner(agent);
  if (!side?.database) throw new Error(`${agent} needs no execution folder`);
  const { label, database } = side;
  const prefix = executionPrefix(agent);
  const partsOf = (name: string) =>
    name.startsWith(prefix) ? folderName.exec(name.slice(prefix.length)) : null;
  if (!process.getuid?.()) throw new Error(`Root may not manage ${label} execution folders`);
  const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
  if (!lstatSync(root).isDirectory() || !onTmpfs(root))
    throw new Error(`${label} requires a tmpfs account root`);
  const tag = process.env[EXECUTION_TAG_ENV];
  const scope = tag?.split("/")[0] ?? "0000000000000000";
  if (tag && (tag !== scope + "/" + id || !/^[a-f0-9]{16}$/.test(scope)))
    throw new Error("Invalid runner execution tag");
  const directory = await exclusive(root, async () => {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix)) continue;
      const parts = partsOf(name);
      if (!parts) throw new Error(`Unknown ${label} execution folder`);
      if (startTime(Number(parts[1])) === parts[2] || live(parts[3]!, parts[4]!)) continue;
      rmSync(join(root, name), { recursive: true, force: true });
    }
    if (!create) return;
    if (free(root) < RESERVE) throw new Error(fullMessage(label));
    const born = startTime(process.pid);
    if (!born) throw new Error(`Cannot identify the ${label} worker`);
    return mkdtempSync(join(root, `${prefix}${process.pid}-${born}-${scope}-${id}-`));
  });
  if (!directory) return;
  chmodSync(directory, 0o700);
  const data = join(directory, ".local/share");
  const databaseFile = join(data, database.file);
  const clean = () => {
    if (live(scope, id)) throw new Error(`${label} execution processes have not exited`);
  };
  const env: Record<string, string> = {
    ...(tag ? { [EXECUTION_TAG_ENV]: tag } : {}),
    [database.variable]: databaseFile,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: join(directory, ".local/state"),
  };
  mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 });
  return {
    directory,
    env,
    clean,
    hasRoom: () => free(root) >= RESERVE,
    async admit(bytes: number, run: () => Promise<void>) {
      await exclusive(root, async () => {
        if (free(root) < RESERVE + Math.ceil(bytes * 2.25)) throw new SessionStorageFull();

        for (const name of readdirSync(root)) {
          const parts = partsOf(name);
          if (parts && startTime(Number(parts[1])) !== parts[2] && live(parts[3]!, parts[4]!))
            throw new SessionStorageFull();
        }
        try {
          await run();
          if (free(root) < RESERVE) throw new SessionStorageFull();
        } catch (error) {
          if (
            !(error instanceof SessionStorageFull) &&
            !storageFull(error) &&
            free(root) >= RESERVE
          )
            throw error;

          clean();
          rmSync(dirname(databaseFile), { recursive: true, force: true });
          throw new SessionStorageFull("Saved session exceeded the remaining temporary storage");
        }
      });
    },
    finish() {
      clean();
      rmSync(directory, { recursive: true });
      if (existsSync(directory)) throw new Error(`${label} execution cleanup failed`);
    },
  };
}

export type TurnStorage = NonNullable<Awaited<ReturnType<typeof prepareTurnStorage>>>;
