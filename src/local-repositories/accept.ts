import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { sleep } from "../core";
import { defaultGitExec, GitCommandError, gitTempDirectory } from "../git";
import type { FolderCopies } from "./copies";
import { plainFile, refused, stats } from "./folder-check";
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

const WRITE_TRIES = 5;
const LOCK_TRIES = 4;
const LOCK_WAIT_MS = 250;
const HEAD_MAX_BYTES = 4096;
// Why: File systems allow 255 bytes for a name, and Git adds `.lock` to it.
const NAME_PART_MAX_BYTES = 250;

const no = (reason: "bad_name" | "branch_exists" | "source_moved") =>
  ({ outcome: "refused", reason }) as const;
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

async function branches(at: At): Promise<Ref[]> {
  const format = "--format=%(refname:lstrip=2)%00%(objectname)%00%(symref)";
  const listed = await folderGit(at, ["for-each-ref", format, "refs/heads"]);
  return listed.split("\n").flatMap((line) => {
    const [name, sha, link] = line.split("\0");
    return name && sha ? [{ name, sha, link: link !== "" }] : [];
  });
}

/* Why: A folder that was just cloned or emptied has a branch checked out that doesn't exist yet.
 * Creating it would change what is checked out there.
 */
async function checkedOut(path: string): Promise<string[]> {
  const git = join(path, ".git");
  const kept = join(git, "worktrees");
  const worktrees = (await stats(kept))?.isDirectory() ? await readdir(kept) : [];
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
const plain = (name: string) => name.normalize("NFC").toLowerCase();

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

export function createBranchWriter(copies: FolderCopies) {
  async function holds(at: At, refs: readonly Ref[], change: Change): Promise<boolean> {
    const found = refs.find(({ name }) => name === change.newBranch);
    if (!found || found.link) return false;
    if (found.sha === change.headSha) return true;
    return await folderGit(at, ["merge-base", "--is-ancestor", change.headSha, found.sha]).then(
      () => true,
      (error: unknown) => {
        if (error instanceof FolderGitError) return false;
        throw error;
      },
    );
  }

  /* Invariant: Null means that nothing stands in the way now. It only reads. */
  async function verdict(
    folder: Folder,
    change: Change,
    cwd: string,
  ): Promise<AcceptLocalChangeResult | null> {
    const { path, branch } = folder;
    const { baseSha, headSha, newBranch } = change;
    const check = await copies.look(folder, cwd);
    if (!check.usable) return badFolder(check);
    const refs = await branches({ path, cwd });
    if (refs.some(({ name, sha, link }) => name === newBranch && sha === headSha && !link))
      return { outcome: "accepted", branch: newBranch, head: headSha };
    // Security: The branch points to another one, and what Git writes for it lands there.
    if (check.branch !== branch || (await hasLinkOnPath(path, branch, newBranch)))
      return badFolder(refused("git_is_a_link"));
    const lockFile = await lockOf(path, [branch, newBranch]);
    if (lockFile) return { outcome: "refused", reason: "locked", lockFile };
    const taken = [...refs.map(({ name }) => name), ...(await checkedOut(path))];
    if (taken.some((name) => sameFile(name, newBranch)) || (await standsInTheWay(path, newBranch)))
      return no("branch_exists");
    return check.head === baseSha ? null : no("source_moved");
  }

  async function write(folder: Folder, change: Change): Promise<AcceptLocalChangeResult> {
    const { id, path, branch } = folder;
    const { baseSha, headSha, newBranch } = change;
    const cwd = await gitTempDirectory("paws-folder-");
    try {
      if (!(await isGoodName(newBranch, cwd))) return no("bad_name");
      const at = { path, cwd };
      let imported = false;
      for (let writes = 0, waits = 0; ;) {
        const found = await verdict(folder, change, cwd);
        const held = found?.outcome === "refused" && found.reason === "locked";
        // Why: The owner's own Git holds a lock for a moment. One that stays was left behind.
        if (held && waits < LOCK_TRIES) {
          waits += 1;
          await sleep(LOCK_WAIT_MS);
          continue;
        }
        if (found) return found;
        if (!imported && headSha !== baseSha) {
          const bundle = join(cwd, "accepted.bundle");
          const ref = `refs/paws/accepted/${headSha}`;
          await copies.git(id, ["update-ref", ref, headSha]);
          await copies.git(id, ["bundle", "create", "--quiet", bundle, ref, `^${baseSha}`]);
          await importToFolder(at, { bundle, ref, base: baseSha });
          imported = true;
          // Why: That can take minutes, and the folder is its owner's. Paws looks again.
          continue;
        }
        if (writes >= WRITE_TRIES) throw new FolderGitError("update-ref");
        writes += 1;
        try {
          const names = { source: branch, target: newBranch };
          await createFolderBranch(at, { ...names, base: baseSha, head: headSha });
        } catch (error) {
          if (!(error instanceof FolderGitError)) throw error;
          continue;
        }
        if (await holds(at, await branches(at), change))
          return { outcome: "accepted", branch: newBranch, head: headSha };
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  return {
    /* Security: The only code that writes to an owner's folder. It adds the accepted commits and
     * one new branch at `headSha`, or changes no branch, file or setting.
     */
    write,
    /* Invariant: Whether an earlier write came through. It only reads the folder, and a folder that
     * can't be read answers with why.
     */
    async find(
      folder: Folder,
      change: Change,
    ): Promise<boolean | Extract<FolderCheck, { usable: false }>> {
      const cwd = await gitTempDirectory("paws-folder-");
      try {
        const check = await copies.look(folder, cwd);
        // Why: The owner can have removed the branch that the work started from.
        if (!check.usable && check.reason !== "no_branch") return check;
        const at = { path: folder.path, cwd };
        return await holds(at, await branches(at), change);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  };
}
