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
import { join } from "node:path";
import { EXECUTION_TAG_ENV } from "../process";
import {
  listExecutionProcesses,
  onTmpfs,
  OPENCODE_EXECUTION_PREFIX,
  RUNNER_ACCOUNT_HOMES,
  startTime,
  type RunnerAccountOwners,
} from "../runner-execution";
import { withFileLock } from "../runner-mise";
import { OPENCODE_DATABASE } from "./opencode-credential";

export const FULL =
  "The shared 256 MiB temporary storage on this issue VM is full. OpenCode cannot start a fresh turn.";
export class SessionStorageFull extends Error {}
const RESERVE = 16 * 1024 * 1024;
const pattern =
  /^\.opencode-(\d+)-(\d+)-([a-f0-9]{16})-([0-7][0-9A-HJKMNP-TV-Z]{25})-[A-Za-z0-9]+$/;
const available = (root: string) => {
  const fs = statfsSync(root);
  return fs.bavail * fs.bsize;
};

export function storageFull(error: unknown) {
  return (
    error instanceof Error && /ENOSPC|SQLITE_FULL|disk is full|no space left/i.test(error.message)
  );
}

// The kernel releases the admission lock on a crash. Never use a shared
// accounting file: the mount's actual available blocks include live turns.
function exclusive<T>(root: string, body: () => Promise<T>) {
  return withFileLock(root, { directory: true, waitMs: 120_000 }, body);
}

function live(scope: string, id: string) {
  return listExecutionProcesses(scope).some((p) => p.executionId === id);
}

export async function prepareOpenCodeExecution(
  agentHome: string,
  owners: RunnerAccountOwners | undefined,
  id: string,
  create: boolean,
  free = available,
) {
  const self = process.getuid?.();
  if (!self || self !== owners?.agentUid || self === owners.runnerUid)
    throw new Error("Only paws-agent may manage OpenCode execution folders");
  const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
  if (!lstatSync(root).isDirectory() || !onTmpfs(root))
    throw new Error("OpenCode requires a tmpfs account root");
  const tag = process.env[EXECUTION_TAG_ENV];
  const scope = tag?.split("/")[0] ?? "0000000000000000";
  if (tag && (tag !== scope + "/" + id || !/^[a-f0-9]{16}$/.test(scope)))
    throw new Error("Invalid runner execution tag");
  const directory = await exclusive(root, async () => {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(OPENCODE_EXECUTION_PREFIX)) continue;
      const parts = pattern.exec(name);
      if (!parts) throw new Error("Unknown OpenCode execution folder");
      if (startTime(Number(parts[1])) === parts[2] || live(parts[3]!, parts[4]!)) continue;
      rmSync(join(root, name), { recursive: true, force: true });
    }
    if (!create) return;
    if (free(root) < RESERVE) throw new Error(FULL);
    const born = startTime(process.pid);
    if (!born) throw new Error("Cannot identify the OpenCode worker");
    return mkdtempSync(
      join(root, `${OPENCODE_EXECUTION_PREFIX}${process.pid}-${born}-${scope}-${id}-`),
    );
  });
  if (!directory) return;
  chmodSync(directory, 0o700);
  const database = join(directory, OPENCODE_DATABASE);
  const clean = () => {
    if (live(scope, id)) throw new Error("OpenCode execution processes have not exited");
  };
  const env = {
    ...(tag ? { [EXECUTION_TAG_ENV]: tag } : {}),
    OPENCODE_DB: database,
    XDG_DATA_HOME: join(directory, ".local/share"),
    XDG_STATE_HOME: join(directory, ".local/state"),
    XDG_CACHE_HOME: join(directory, ".cache"),
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
  };
  mkdirSync(join(env.XDG_DATA_HOME, "opencode"), { recursive: true, mode: 0o700 });
  return {
    directory,
    env,
    clean,
    hasRoom: () => free(root) >= RESERVE,
    async admit(bytes: number, run: () => Promise<void>) {
      await exclusive(root, async () => {
        // Import creates the database and a journal. Leave margin above the
        // measured ~2x peak and enough space for an empty turn and handoff.
        if (free(root) < RESERVE + Math.ceil(bytes * 2.25)) throw new SessionStorageFull();
        // A killed importer releases its lock before its CLI necessarily exits.
        for (const name of readdirSync(root)) {
          const parts = pattern.exec(name);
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
          // No sign-in has been placed yet. Discard only this private, partial import.
          clean();
          rmSync(join(env.XDG_DATA_HOME, "opencode"), { recursive: true, force: true });
          throw new SessionStorageFull("Saved session exceeded the remaining temporary storage");
        }
      });
    },
    finish() {
      clean();
      rmSync(directory, { recursive: true });
      if (existsSync(directory)) throw new Error("OpenCode execution cleanup failed");
    },
  };
}

export type OpenCodeExecution = NonNullable<Awaited<ReturnType<typeof prepareOpenCodeExecution>>>;
