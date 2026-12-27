import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { defaultGitExec, GitCommandError } from "../git";
import { BASE_GIT_ENV, folderGit, FolderGitError } from "./folder-git";
import type { FolderCheck, FolderRefusal } from "./types";

const MESSAGES: Readonly<Record<FolderRefusal, string>> = {
  not_a_repository:
    "Paws found no Git repository in this folder. Choose the folder that holds .git.",
  bare: "This is a bare repository, with no files to work on. Choose a normal clone of it.",
  linked_worktree:
    "The Git data of this folder is in another folder. Choose the main folder of the repository.",
  git_is_a_link:
    "This folder, or a part of its .git, is a link to another place. Choose the real folder.",
  no_branch: "Paws found no commit on that branch. Check out a branch with a commit, or name one.",
  shallow_or_partial:
    "This is a shallow or partial clone, so some commits or files are missing. Fetch them all first.",
  borrowed_objects:
    "This repository borrows its commits from another folder. Make it independent of that folder first.",
  unsupported_format: "Paws can't read the format of this repository.",
  replaced_objects: "This repository replaces some of its commits. Remove the replacements first.",
  unsafe_config:
    "The Git settings of this folder load another file or set up a hook. Remove include, includeIf and hook from .git/config first.",
  submodules: "This branch has submodules, and Paws can't copy those.",
  large_file_storage: "This branch keeps files in Git LFS, and Paws can't copy those.",
  other_owner: "This folder belongs to another user of this computer.",
  damaged:
    "Git finds damaged commits or files on this branch. Run git fsck --strict there to see which.",
  too_large: "This repository has more files or branches than Paws can check.",
};

const SAFE_EXTENSIONS: Readonly<Record<string, readonly string[] | null>> = {
  noop: null,
  "noop-v1": null,
  preciousobjects: null,
  worktreeconfig: null,
  relativeworktrees: null,
  objectformat: ["sha1"],
  compatobjectformat: ["sha1"],
  refstorage: ["files"],
};

const CONFIG_MAX_BYTES = 1024 * 1024;
const PACKED_REFS_MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 2_000_000;
const COMMIT = /^[0-9a-f]{40}$/;

type FolderInput = {
  path: string;
  branch: string | null;
  // Security: A private folder of Paws. Git starts here and reads a copy of the settings here.
  cwd: string;
  uid?: number | undefined;
  signal?: AbortSignal | undefined;
};

export function refused(reason: FolderRefusal): FolderCheck & { usable: false } {
  return { usable: false, reason, message: MESSAGES[reason] };
}

/* Why: The folder's owner works on while Paws looks. Their Git removes an empty directory at any
 * moment, also one that Paws saw just before.
 */
export async function unlessGone<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

export const stats = (path: string): Promise<Stats | null> => unlessGone(lstat(path));

class Refused extends Error {
  constructor(readonly reason: FolderRefusal) {
    super(reason);
  }
}

/* Security: The system's own error names the folder, so what goes on from here is only its code. */
export function refusalOf(error: unknown): FolderRefusal {
  if (error instanceof Refused) return error.reason;
  const { code } = error as NodeJS.ErrnoException;
  if (code === "ELOOP") return "git_is_a_link";
  if (code === "EACCES" || code === "EPERM") return "other_owner";
  if (code) throw new Error(`Paws couldn't read the registered folder (${code}).`);
  throw error;
}

/* Security: The kind and size are those of the file that is open. Another file can stand there by
 * now, and one that is no plain file could keep Paws waiting.
 */
export async function plainFile(path: string, limit: number): Promise<Buffer | null> {
  const how = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await unlessGone(open(path, how));
  if (!file) return null;
  try {
    const found = await file.stat();
    if (!found.isFile()) throw new Refused("not_a_repository");
    if (found.size > limit) throw new Refused("too_large");
    const bytes = Buffer.alloc(found.size);
    const { bytesRead } = await file.read(bytes, 0, found.size, 0);
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/* Security: Git follows a link anywhere in here, also to another repository that its owner never
 * chose, and it waits at a pipe.
 */
async function entriesRefusal(
  dir: string,
  signal: AbortSignal | undefined,
): Promise<FolderRefusal | null> {
  const roots = [join(dir, "objects"), join(dir, "refs")];
  const waiting = [...roots];
  let seen = 0;
  for (let at = waiting.pop(); at !== undefined; at = waiting.pop()) {
    signal?.throwIfAborted();
    const entries = await unlessGone(readdir(at, { withFileTypes: true }));
    if (!entries && roots.includes(at)) return "not_a_repository";
    if (!entries) continue;
    seen += entries.length;
    if (seen > MAX_ENTRIES) return "too_large";
    for (const entry of entries) {
      const path = join(at, entry.name);
      // Why: Some file systems don't say the kind of an entry in the list.
      const known = entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();
      const kind = known ? entry : await stats(path);
      if (!kind) continue;
      if (kind.isSymbolicLink()) return "git_is_a_link";
      if (kind.isDirectory()) waiting.push(path);
      else if (!kind.isFile()) return "not_a_repository";
    }
  }
  return null;
}

const filled = async (path: string) => ((await stats(path))?.size ?? 0) > 0;

async function looksBare(path: string): Promise<boolean> {
  const parts = await Promise.all(
    ["HEAD", "objects", "refs"].map((name) => stats(join(path, name))),
  );
  return parts.every((part) => part !== null);
}

/* Security: Everything Git reads to find out what the repository is. A link here can lead to
 * another user's data, and an unknown kind of file can keep Git waiting.
 */
export async function placeRefusal(
  path: string,
  uid: number | undefined,
): Promise<FolderRefusal | null> {
  const folder = await stats(path);
  if (!folder) return "not_a_repository";
  if (folder.isSymbolicLink() || (await realpath(path)) !== path) return "git_is_a_link";
  if (!folder.isDirectory()) return "not_a_repository";
  const dir = join(path, ".git");
  const git = await stats(dir);
  if (!git) return (await looksBare(path)) ? "bare" : "not_a_repository";
  if (git.isSymbolicLink()) return "git_is_a_link";
  if (git.isFile()) return "linked_worktree";
  if (!git.isDirectory()) return "not_a_repository";
  const owned = [folder, git];
  for (const [name, kind] of [
    ["HEAD", "file"],
    ["config", "file"],
    ["config.worktree", "file"],
    ["commondir", "file"],
    ["packed-refs", "file"],
    ["shallow", "file"],
    ["info", "directory"],
    ["info/grafts", "file"],
    ["info/attributes", "file"],
    ["refs", "directory"],
    ["refs/heads", "directory"],
    ["refs/replace", "directory"],
    ["objects", "directory"],
    ["objects/info", "directory"],
    ["objects/info/alternates", "file"],
    ["objects/info/http-alternates", "file"],
    ["objects/pack", "directory"],
  ] as const) {
    const part = await stats(join(dir, name));
    if (!part) {
      if (["HEAD", "objects", "refs"].includes(name)) return "not_a_repository";
      continue;
    }
    if (part.isSymbolicLink()) return "git_is_a_link";
    if (!(kind === "file" ? part.isFile() : part.isDirectory())) return "not_a_repository";
    owned.push(part);
  }
  if (uid !== undefined && owned.some((part) => part.uid !== uid)) return "other_owner";
  return (await stats(join(dir, "commondir"))) ? "linked_worktree" : null;
}

/* Security: Git reads a copy of the settings in Paws' own folder, so its own rules for the format
 * apply and no included file is opened.
 */
async function folderSettings(input: FolderInput): Promise<[string, string][] | null> {
  const settings: [string, string][] = [];
  for (const name of ["config", "config.worktree"]) {
    const file = join(input.path, ".git", name);
    const text = await plainFile(file, CONFIG_MAX_BYTES);
    if (!text) continue;
    const copy = join(input.cwd, name);
    await writeFile(copy, text, { mode: 0o600 });
    try {
      const { stdout } = await defaultGitExec()(
        ["config", "--file", copy, "--no-includes", "--null", "--list"],
        { cwd: input.cwd, env: BASE_GIT_ENV, ...(input.signal ? { signal: input.signal } : {}) },
      );
      for (const entry of stdout.split("\0").filter(Boolean)) {
        const at = entry.indexOf("\n");
        settings.push(at === -1 ? [entry, "true"] : [entry.slice(0, at), entry.slice(at + 1)]);
      }
    } catch (error) {
      if (error instanceof GitCommandError) return null;
      throw error;
    }
  }
  return settings;
}

const isOn = (value: string) => !["false", "no", "off", "0", ""].includes(value.toLowerCase());

function settingsRefusal(settings: readonly [string, string][]): FolderRefusal | null {
  const names = settings.map(([key]) => key);
  if (names.some((key) => /^(?:include|includeif|hook)\./i.test(key))) return "unsafe_config";
  if (settings.some(([key, value]) => key === "core.bare" && isOn(value))) return "bare";
  if (names.includes("core.worktree")) return "linked_worktree";
  if (
    names.includes("extensions.partialclone") ||
    names.some((key) => /^remote\..*\.partialclonefilter$/i.test(key)) ||
    settings.some(([key, value]) => /^remote\..*\.promisor$/i.test(key) && isOn(value))
  )
    return "shallow_or_partial";
  for (const [key, value] of settings) {
    if (key === "core.repositoryformatversion" && !["0", "1"].includes(value))
      return "unsupported_format";
    if (!key.startsWith("extensions.")) continue;
    const allowed = SAFE_EXTENSIONS[key.slice("extensions.".length)];
    if (allowed === undefined || (allowed && !allowed.includes(value.toLowerCase())))
      return "unsupported_format";
  }
  return null;
}

async function namesIn(path: string): Promise<string[]> {
  return (await unlessGone(readdir(path))) ?? [];
}

export const usesLargeFileStorage = (attributes: string) =>
  /^(?![ \t]*#).*[ \t]filter=lfs(?:\s|$)/m.test(attributes);

async function objectsRefusal(dir: string): Promise<FolderRefusal | null> {
  if (await filled(join(dir, "shallow"))) return "shallow_or_partial";
  if ((await namesIn(join(dir, "objects/pack"))).some((name) => name.endsWith(".promisor")))
    return "shallow_or_partial";
  for (const name of ["alternates", "http-alternates"])
    if (await filled(join(dir, "objects/info", name))) return "borrowed_objects";
  if (await filled(join(dir, "info/grafts"))) return "replaced_objects";
  if ((await namesIn(join(dir, "refs/replace"))).length > 0) return "replaced_objects";
  const packed = await plainFile(join(dir, "packed-refs"), PACKED_REFS_MAX_BYTES);
  if (packed?.includes(" refs/replace/")) return "replaced_objects";
  const attributes = await plainFile(join(dir, "info/attributes"), CONFIG_MAX_BYTES);
  return attributes && usesLargeFileStorage(attributes.toString("latin1"))
    ? "large_file_storage"
    : null;
}

// Security: Git reads `^`, `~`, `:` and `@{` in a name as questions about other commits.
const isBranchName = (name: string) =>
  name.length > 0 &&
  name.length <= 255 &&
  // oxlint-disable-next-line no-control-regex
  !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock(?:\/|$)/.test(name);

async function branchHead(
  input: FolderInput,
): Promise<Readonly<{ branch: string; head: string }> | null> {
  try {
    if (input.branch !== null && !isBranchName(input.branch)) return null;
    // Security: Git also finds a tag or a stash under a branch's name. This is what it really is.
    const full = await folderGit(input, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--symbolic-full-name",
      input.branch === null ? "HEAD" : `refs/heads/${input.branch}`,
    ]);
    if (!full.startsWith("refs/heads/")) return null;
    const branch = full.slice("refs/heads/".length);
    if (!isBranchName(branch)) return null;
    const head = await folderGit(input, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]);
    return COMMIT.test(head) ? { branch, head } : null;
  } catch (error) {
    if (error instanceof FolderGitError) return null;
    throw error;
  }
}

/* Security: Files are read first, and Git starts on the folder only when they are safe. What the
 * branch holds is checked in Paws' own copy.
 */
export async function checkFolder(input: FolderInput): Promise<FolderCheck> {
  // oxlint-disable-next-line no-control-regex
  if (!isAbsolute(input.path) || /[\u0000-\u001f]/.test(input.path))
    return refused("not_a_repository");
  try {
    const place = await placeRefusal(input.path, input.uid ?? process.getuid?.());
    if (place) return refused(place);
    const settings = await folderSettings(input);
    if (!settings) return refused("unsupported_format");
    const dir = join(input.path, ".git");
    const reason =
      settingsRefusal(settings) ??
      (await objectsRefusal(dir)) ??
      (await entriesRefusal(dir, input.signal));
    if (reason) return refused(reason);
  } catch (error) {
    input.signal?.throwIfAborted();
    return refused(refusalOf(error));
  }
  const found = await branchHead(input);
  return found ? { usable: true, ...found } : refused("no_branch");
}
