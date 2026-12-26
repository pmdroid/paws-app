import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { commitIdentityEnv } from "../core";
import { defaultGitExec, GitCommandError } from "../git";
import { PAWS_COMMIT_BOT } from "./access";

const exec = promisify(execFile);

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

const LIMIT_MS = {
  "rev-parse": 30_000,
  "for-each-ref": 30_000,
  "rev-list": 60_000,
  bundle: 10 * 60_000,
} as const;
const IMPORT_MS = 10 * 60_000;
const WRITE_MS = 30_000;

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

const SAFE_GIT_ENV: Readonly<Record<string, string>> = {
  ...BASE_GIT_ENV,
  GIT_OPTIONAL_LOCKS: "0",
  // Security: Wins over every `protocol.*.allow` in the folder. No protocol has this name.
  GIT_ALLOW_PROTOCOL: "none",
};

function folderGitEnv(path: string): Record<string, string> {
  return {
    ...SAFE_GIT_ENV,
    // Security: Every user of the computer can read the arguments of a program, not its environment.
    GIT_DIR: `${path}/.git`,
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
    super(`Git couldn't use the registered folder (${command}).`);
    this.name = "FolderGitError";
  }
}

type FolderCommand =
  | readonly ["rev-parse", ...string[]]
  | readonly ["for-each-ref", ...string[]]
  | readonly ["rev-list", "--count", "-1", string, string]
  | readonly ["bundle", "create", ...string[]];

/* Security: Git runs on the owner's folder only in this module. These commands read commits and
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

/* Security: A version of Git before 2.31 doesn't know settings from the environment and would run
 * the owner's hooks. It knows these.
 */
async function writingGit(
  command: readonly [string, ...string[]],
  options: {
    cwd: string;
    places: Record<string, string>;
    timeout?: number;
    settings?: readonly (readonly [string, string])[];
    input?: string;
  },
): Promise<void> {
  const { cwd, places, input, settings = [] } = options;
  const safe = [...OVERRIDES, ...settings].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  try {
    const running = exec("/usr/bin/git", [...safe, ...command], {
      cwd,
      env: { ...SAFE_GIT_ENV, ...places },
      timeout: options.timeout ?? WRITE_MS,
    });
    running.child.stdin?.on("error", () => {}).end(input);
    await running;
  } catch {
    throw new FolderGitError(command[0]);
  }
}

/* Security: Adds the commits of a bundle to the folder's objects, and nothing else. Git works in a
 * repository of Paws that only borrows the folder's object store, so no setting, hook or branch of
 * the folder takes part. Until a branch names them, nothing in the folder can see these commits.
 */
export async function importToFolder(
  folder: { path: string; cwd: string },
  commits: { bundle: string; ref: string; base: string },
): Promise<void> {
  const { cwd } = folder;
  const own = join(cwd, "import.git");
  const objects = join(folder.path, ".git/objects");
  // Why: Who may read the new files follows from the folder, not from how Paws was started.
  const mode = (0o600 | ((await stat(objects)).mode & 0o666)).toString(8);
  await writingGit(["init", "--quiet", "--bare", "--template=", `--shared=0${mode}`, own], {
    cwd,
    places: {},
  });
  const places = {
    GIT_DIR: own,
    GIT_OBJECT_DIRECTORY: objects,
    // Security: A bundle is a file, and no other kind of source is open.
    GIT_ALLOW_PROTOCOL: "file",
  };
  // Why: The bundle builds on this commit, and Git asks whether a branch here has it.
  await writingGit(["update-ref", "refs/heads/base", commits.base], { cwd, places });
  await writingGit(
    [
      ...(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"] as const),
      ...["--recurse-submodules=no", "--no-auto-maintenance", commits.bundle, commits.ref],
    ],
    { cwd, places, timeout: IMPORT_MS },
  );
}

/* Invariant: Creates `target` at `head` only while `source` is at `base`, in one step, or changes
 * nothing. An error can also mean that the answer got lost, so the caller looks at the branch.
 *
 * Security: Git works from a directory of Paws with a HEAD of its own, as it does for a linked
 * worktree. Without that, checking `source` leaves a line in the history of the folder's HEAD.
 */
export async function createFolderBranch(
  folder: { path: string; cwd: string },
  branch: { source: string; base: string; target: string; head: string },
): Promise<void> {
  const own = join(folder.cwd, "write");
  await mkdir(own, { recursive: true, mode: 0o700 });
  await writeFile(join(own, "HEAD"), "ref: refs/paws/none\n");
  await writeFile(join(own, "commondir"), `${folder.path}/.git\n`);
  await writingGit(["update-ref", "--no-deref", "--stdin"], {
    cwd: folder.cwd,
    places: { GIT_DIR: own, ...commitIdentityEnv(PAWS_COMMIT_BOT) },
    settings: [
      ["core.logAllRefUpdates", "false"],
      ["core.filesRefLockTimeout", "1000"],
    ],
    input: [
      "start",
      `verify refs/heads/${branch.source} ${branch.base}`,
      `create refs/heads/${branch.target} ${branch.head}`,
      "prepare",
      "commit",
      "",
    ].join("\n"),
  });
}
