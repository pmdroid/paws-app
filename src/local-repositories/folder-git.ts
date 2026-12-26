import { defaultGitExec, GitCommandError } from "../git";

/* Security: These win over the folder's own settings, and Git hands them on to the programs that
 * it starts. `false` is a program that does nothing, for settings that can't be empty.
 */
const OVERRIDES: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.sshCommand", "false"],
  ["core.alternateRefsCommand", "false"],
  ["credential.helper", ""],
  ["uploadpack.packObjectsHook", "false"],
  ["protocol.allow", "never"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["transfer.fsckObjects", "true"],
  // Security: Any path can stand here, and Git reads a device without an end.
  ["core.attributesFile", "/dev/null"],
  // Security: Helper files that can say something else than the commits do.
  ["core.commitGraph", "false"],
  ["core.multiPackIndex", "false"],
  ["pack.useBitmaps", "false"],
];

const LIMIT_MS = { "rev-parse": 30_000, bundle: 10 * 60_000 } as const;

export const BASE_GIT_ENV = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
} as const;

function folderGitEnv(path: string): Record<string, string> {
  return {
    ...BASE_GIT_ENV,
    // Security: Every user of the computer can read the arguments of a program, not its environment.
    GIT_DIR: `${path}/.git`,
    GIT_OPTIONAL_LOCKS: "0",
    // Security: Wins over every `protocol.*.allow` in the folder. No protocol has this name.
    GIT_ALLOW_PROTOCOL: "none",
    GIT_CONFIG_COUNT: String(OVERRIDES.length),
    ...Object.fromEntries(
      OVERRIDES.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  };
}

// Security: Git's own error names the folder, and an error can end up in a prompt or a log.
export class FolderGitError extends Error {
  constructor(command: string) {
    super(`Git couldn't read the registered folder (${command}).`);
    this.name = "FolderGitError";
  }
}

type FolderCommand =
  | readonly ["rev-parse", ...string[]]
  | readonly ["bundle", "create", ...string[]];

/* Security: The only place where Git runs on the owner's folder. Both commands read commits and
 * write nothing there. Git starts outside the folder, so it never looks at the files in it.
 */
export async function folderGit(
  folder: { path: string; cwd: string; signal?: AbortSignal | undefined },
  command: FolderCommand,
): Promise<string> {
  const late = AbortSignal.timeout(LIMIT_MS[command[0]]);
  try {
    const { stdout } = await defaultGitExec()([...command], {
      cwd: folder.cwd,
      env: folderGitEnv(folder.path),
      signal: folder.signal ? AbortSignal.any([folder.signal, late]) : late,
    });
    // Security: A name can end in a kind of space, and without it is another branch.
    return stdout.replace(/\n$/, "");
  } catch (error) {
    folder.signal?.throwIfAborted();
    if (error instanceof GitCommandError || late.aborted) throw new FolderGitError(command[0]);
    throw error;
  }
}
