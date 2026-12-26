import { constants } from "node:fs";
import { access, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sleep } from "../core";
import { defaultGitExec, GitCommandError, gitTempDirectory } from "../git";
import type { FolderCopies } from "./copies";
import { plainFile, refusalOf, refused, stats, unlessGone } from "./folder-check";
import {
  BASE_GIT_ENV,
  createFolderBranch,
  folderGit,
  FolderGitError,
  importToFolder,
} from "./folder-git";
import {
  NewBranchSchema,
  type AcceptLocalChangeResult,
  type FolderCheck,
  type LocalRepository,
} from "./types";

type Folder = Pick<LocalRepository, "id" | "path" | "branch">;
type Change = Readonly<{ baseSha: string; headSha: string; newBranch: string }>;
type At = { path: string; cwd: string };
type Ref = Readonly<{ name: string; sha: string; link: boolean }>;
type Refusal = Extract<AcceptLocalChangeResult, { outcome: "refused" }>;
type Reason = Exclude<Refusal["reason"], "locked" | "folder">;
// Invariant: `unclear` means that the name is there, and Paws can't tell where it came from.
type Found = "written" | "unclear" | "missing";

const WRITE_TRIES = 5;
const LOCK_TRIES = 4;
const LOCK_WAIT_MS = 250;
const HEAD_MAX_BYTES = 4096;
// Why: File systems allow 255 bytes for a name, and Git adds `.lock` to it.
const NAME_PART_MAX_BYTES = 250;

const no = (reason: Reason) => ({ outcome: "refused", reason }) as const;
const badFolder = (check: Extract<FolderCheck, { usable: false }>) =>
  ({ outcome: "refused", reason: "folder", check }) as const;

async function isGoodName(name: string, cwd: string): Promise<boolean> {
  if (!NewBranchSchema.safeParse(name).success) return false;
  if (name.split("/").some((part) => Buffer.byteLength(part) > NAME_PART_MAX_BYTES)) return false;
  try {
    // Why: Git's own rules, asked outside the folder.
    const args = ["check-ref-format", "--branch", name];
    const { stdout } = await defaultGitExec()(args, { cwd, env: BASE_GIT_ENV });
    return stdout === `${name}\n`;
  } catch (error) {
    if (error instanceof GitCommandError) return false;
    throw error;
  }
}

async function branches(at: At, pattern = "refs/heads"): Promise<Ref[]> {
  const format = "--format=%(refname:lstrip=2)%00%(objectname)%00%(symref)";
  const listed = await folderGit(at, ["for-each-ref", format, pattern]);
  return listed.split("\n").flatMap((line) => {
    const [name, sha, link] = line.split("\0");
    return name && sha ? [{ name, sha, link: link !== "" }] : [];
  });
}

// Why: Git calls a name ambiguous when a tag or a branch of a remote has it too.
async function isOtherRef(at: At, name: string): Promise<boolean> {
  const same = await Promise.all([
    branches(at, `refs/tags/${name}`),
    branches(at, `refs/remotes/${name}`),
  ]);
  return same.flat().some((ref) => ref.name === name);
}

/* Why: A folder that was just cloned or emptied has a branch checked out that doesn't exist yet.
 * Creating it would change what is checked out there.
 */
async function checkedOut(path: string): Promise<string[]> {
  const git = join(path, ".git");
  const kept = join(git, "worktrees");
  const isThere = (await stats(kept))?.isDirectory();
  const worktrees = (isThere && (await unlessGone(readdir(kept)))) || [];
  const heads = [join(git, "HEAD"), ...worktrees.map((name) => join(kept, name, "HEAD"))];
  const names: string[] = [];
  for (const head of heads) {
    const text = (await plainFile(head, HEAD_MAX_BYTES))?.toString() ?? "";
    const [, name] = /^ref:\s*refs\/heads\/(.*?)\s*$/.exec(text) ?? [];
    if (name) names.push(name);
  }
  return names;
}

/* Why: The file system of a Mac reads `Fix` and `fix` as one file. A new branch that differs only
 * in that way would stand in front of the old one.
 */
const plain = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase();

function sameFile(one: string, other: string): boolean {
  const [a, b] = [plain(one), plain(other)];
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/* Security: Git follows a link on the way to a branch or its history, and would then write outside
 * the folder.
 */
async function hasLinkOnPath(path: string, source: string, target: string): Promise<boolean> {
  const git = join(path, ".git");
  for (const file of [
    `refs/heads/${source}`,
    `refs/heads/${target}`,
    `logs/refs/heads/${target}`,
  ]) {
    let at = git;
    for (const part of file.split("/")) {
      at = join(at, part);
      const found = await stats(at);
      if (!found) break;
      if (found.isSymbolicLink()) return true;
    }
  }
  return false;
}

// Why: Something other than a branch can stand where Git needs a file or a directory.
async function standsInTheWay(path: string, name: string): Promise<boolean> {
  let at = join(path, ".git/refs/heads");
  for (const part of name.split("/")) {
    at = join(at, part);
    const found = await stats(at);
    if (!found) return false;
    if (!found.isDirectory()) return true;
  }
  return false;
}

async function lockOf(path: string, names: readonly string[]): Promise<string | null> {
  for (const name of names) {
    const lockFile = `.git/refs/heads/${name}.lock`;
    if (await stats(join(path, lockFile))) return lockFile;
  }
  return null;
}

/* Why: A folder can be mounted read-only, or belong to its owner only in part. Asking first keeps a
 * large change from being copied for nothing.
 */
async function isWritable(path: string, target: string): Promise<boolean> {
  const git = join(path, ".git");
  let branch = dirname(join(git, "refs/heads", target));
  while (!(await stats(branch))) branch = dirname(branch);
  const packs = join(git, "objects/pack");
  const places = [branch, join(git, "objects"), ...((await stats(packs)) ? [packs] : [])];
  try {
    // Why: A place that is gone by now says nothing, and the write itself decides.
    const asked = places.map((place) => unlessGone(access(place, constants.W_OK | constants.X_OK)));
    await Promise.all(asked);
    return true;
  } catch {
    return false;
  }
}

// Security: What the system says about a file names the folder, and none of that goes on from here.
async function reading<T>(work: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await work();
  } catch (error) {
    return badFolder(refused(refusalOf(error)));
  }
}

async function inTemp<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await gitTempDirectory("paws-folder-");
  try {
    return await work(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function look(at: At, change: Change): Promise<Found> {
  const { headSha, newBranch } = change;
  const refs = await branches(at, `refs/heads/${newBranch}`);
  const found = refs.find(({ name }) => name === newBranch);
  if (!found) return "missing";
  if (found.link) return "unclear";
  if (found.sha === headSha) return "written";
  // Why: The owner may have committed on the new branch by now.
  const left = await folderGit(at, ["rev-list", "--count", "-1", headSha, `^${found.sha}`]);
  return left === "0" ? "written" : "unclear";
}

export function createBranchWriter(copies: FolderCopies) {
  /* Invariant: Null means that nothing stands in the way now. It only reads. */
  async function verdict(
    folder: Folder,
    change: Change,
    cwd: string,
  ): Promise<AcceptLocalChangeResult | null> {
    const { path, branch } = folder;
    const { baseSha, headSha, newBranch } = change;
    const at = { path, cwd };
    const check = await copies.look(folder, cwd);
    if (!check.usable) return badFolder(check);
    const refs = await branches(at).catch((error: unknown) => {
      if (error instanceof FolderGitError) return null;
      throw error;
    });
    if (!refs) return badFolder(refused("too_large"));
    if (refs.some(({ name, sha, link }) => name === newBranch && sha === headSha && !link))
      return { outcome: "accepted", branch: newBranch, head: headSha };
    // Security: The branch points to another one, and what Git writes for it lands there.
    if (check.branch !== branch || (await hasLinkOnPath(path, branch, newBranch)))
      return badFolder(refused("git_is_a_link"));
    const lockFile = await lockOf(path, [branch, newBranch]);
    if (lockFile) return { outcome: "refused", reason: "locked", lockFile };
    const taken = [...refs.map(({ name }) => name), ...(await checkedOut(path))];
    if (
      taken.some((name) => sameFile(name, newBranch)) ||
      (await standsInTheWay(path, newBranch)) ||
      (await isOtherRef(at, newBranch))
    )
      return no("branch_exists");
    if (check.head !== baseSha) return no("source_moved");
    return (await isWritable(path, newBranch)) ? null : no("not_writable");
  }

  async function bringCommits(folder: Folder, change: Change, cwd: string): Promise<boolean> {
    const { id, path } = folder;
    const { baseSha, headSha } = change;
    const bundle = join(cwd, "accepted.bundle");
    const ref = `refs/paws/accepted/${headSha}`;
    await copies.git(id, ["update-ref", ref, headSha]);
    await copies.git(id, ["bundle", "create", "--quiet", bundle, ref, `^${baseSha}`]);
    try {
      await importToFolder({ path, cwd }, { bundle, ref, base: baseSha });
      return true;
    } catch (error) {
      if (error instanceof FolderGitError) return false;
      throw error;
    }
  }

  return {
    /* Security: The only code that writes to an owner's folder. It adds the accepted commits and
     * one new branch at `headSha`, or changes no branch, file or setting. `mayWrite` is asked right
     * before each write.
     *
     * Invariant: Once `tried` is true, only `find` can say that the branch wasn't written.
     */
    async write(
      folder: Folder,
      change: Change,
      steps: { mayWrite: () => Promise<Refusal | null>; tried: () => void },
    ): Promise<AcceptLocalChangeResult> {
      const { path, branch } = folder;
      const { baseSha, headSha, newBranch } = change;
      return inTemp(async (cwd) => {
        if (!(await isGoodName(newBranch, cwd))) return no("bad_name");
        let imported = headSha === baseSha;
        for (let writes = 0, waits = 0; ;) {
          const found = await reading(() => verdict(folder, change, cwd));
          const held = found?.outcome === "refused" && found.reason === "locked";
          // Why: The owner's own Git holds a lock for a moment. One that stays was left behind.
          if (held && waits < LOCK_TRIES) {
            waits += 1;
            await sleep(LOCK_WAIT_MS);
            continue;
          }
          const stop = found ?? (await steps.mayWrite());
          if (stop) return stop;
          if (!imported) {
            const brought = await reading(() => bringCommits(folder, change, cwd));
            if (typeof brought !== "boolean") return brought;
            if (!brought) return no("not_writable");
            imported = true;
            // Why: That can take minutes, and the folder is its owner's. Paws looks again.
            continue;
          }
          if (writes >= WRITE_TRIES) return no("not_writable");
          writes += 1;
          steps.tried();
          try {
            const names = { source: branch, target: newBranch };
            await createFolderBranch({ path, cwd }, { ...names, base: baseSha, head: headSha });
          } catch (error) {
            // Why: The branch can be there all the same, and the next look finds it.
            if (!(error instanceof FolderGitError)) throw error;
          }
        }
      });
    },

    /* Invariant: Whether an earlier write came through. It only reads the folder, and a folder that
     * can't be read answers with why.
     */
    find: (folder: Folder, change: Change): Promise<Found | Refusal> =>
      inTemp((cwd) =>
        reading(async () => {
          const check = await copies.look(folder, cwd);
          // Why: The owner can have removed the branch that the work started from.
          return check.usable || check.reason === "no_branch"
            ? look({ path: folder.path, cwd }, change)
            : badFolder(check);
        }),
      ),

    /* Why: A Git that is stopped right after it wrote leaves its lock file, and the owner's own Git
     * then can't commit on the branch. Paws names the file and never removes it. A lock that goes
     * away belongs to a Git that is still at work.
     */
    async leftLock({ path, branch }: Folder, newBranch: string): Promise<string | null> {
      for (let waits = 0; ; waits += 1) {
        const seen = await reading(async () => ({
          lockFile: (await hasLinkOnPath(path, branch, newBranch))
            ? null
            : await lockOf(path, [branch, newBranch]),
        }));
        const lockFile = "lockFile" in seen ? seen.lockFile : null;
        if (!lockFile || waits >= LOCK_TRIES) return lockFile;
        await sleep(LOCK_WAIT_MS);
      }
    },
  };
}
