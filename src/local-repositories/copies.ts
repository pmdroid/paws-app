import { execFile } from "node:child_process";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isLocalRepository, type LocalRepositoryId, type RepositoryId } from "../core";
import { gitTempDirectory } from "../git";
import { checkFolder, refused, usesLargeFileStorage } from "./folder-check";
import { BASE_GIT_ENV, folderGit, FolderGitError } from "./folder-git";
import type { FolderCheck, FolderRefusal, LocalRepository } from "./types";

const exec = promisify(execFile);
const COPY_GIT_MS = 10 * 60_000;
const FILE_LIST_MAX_BYTES = 128 * 1024 * 1024;
const ATTRIBUTES_MAX_BYTES = 16 * 1024 * 1024;
const TRIES = 3;
const COMMIT = /^[0-9a-f]{40}$/;

/* Invariant: Paws, its runners and their agents read `main` as the branch that work starts from,
 * so the copy calls the owner's branch `main`, whatever its name is in the folder.
 */
export const COPY_BRANCH = "refs/heads/main";
const INCOMING = "refs/paws/incoming";

/* Why: Old versions of Git and other programs wrote these, and they are only untidy. Everything
 * else that Git finds wrong keeps the branch out.
 */
const UNTIDY = [
  ...["zeroPaddedFilemode", "missingEmail", "missingNameBeforeEmail", "missingSpaceBeforeEmail"],
  ...["missingSpaceBeforeDate", "badDate", "badDateOverflow", "badEmail", "badName"],
  ...["badTimezone", "zeroPaddedDate", "multipleAuthors", "nulInCommit"],
];

type Folder = Pick<LocalRepository, "id" | "path"> & { branch: string | null };

export type FolderCopies = ReturnType<typeof createFolderCopies>;

export class CopyGitError extends Error {
  readonly exit: number | null;
  readonly tooLarge: boolean;
  // Invariant: Git read the objects and found them wrong. A full disk or a stopped Git isn't this.
  readonly damage: boolean;
  constructor(command: string, failure: Readonly<{ code?: unknown; stderr?: unknown }>) {
    const { code, stderr } = failure;
    super(`Git couldn't use the copy of a registered folder (${command} ${String(code)}).`);
    this.name = "CopyGitError";
    this.exit = typeof code === "number" ? code : null;
    this.tooLarge = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    this.damage = /\bfsck error\b/.test(String(stderr));
  }
}

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const { promise, reject } = Promise.withResolvers<never>();
  const stop = () => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return Promise.race([work, promise]).finally(() => signal.removeEventListener("abort", stop));
}

export function createFolderCopies(options: { root: string; uid?: number }) {
  const queues = new Map<LocalRepositoryId, Promise<unknown>>();

  function copyPath(id: RepositoryId): string {
    const [, key] = /^local:([0-9A-HJKMNP-TV-Z]{26})$/.exec(id) ?? [];
    if (!key || !isLocalRepository(id)) throw new Error("Not a registered folder");
    return join(options.root, `${key}.git`);
  }

  type More = {
    signal?: AbortSignal | undefined;
    input?: string;
    // Invariant: Another repository of Paws than the copy itself.
    at?: string;
    most?: number;
  };

  async function git(
    id: LocalRepositoryId,
    args: readonly string[],
    more: More = {},
  ): Promise<string> {
    more.signal?.throwIfAborted();
    try {
      const running = exec("/usr/bin/git", [`--git-dir=${more.at ?? copyPath(id)}`, ...args], {
        cwd: options.root,
        env: BASE_GIT_ENV,
        encoding: "utf8",
        maxBuffer: more.most ?? FILE_LIST_MAX_BYTES,
        timeout: COPY_GIT_MS,
        ...(more.signal ? { signal: more.signal } : {}),
      });
      running.child.stdin?.on("error", () => {}).end(more.input);
      return (await running).stdout;
    } catch (error) {
      more.signal?.throwIfAborted();
      const command = args.find((arg, at) => arg !== "-c" && args[at - 1] !== "-c");
      throw new CopyGitError(String(command), error as { code?: unknown; stderr?: unknown });
    }
  }

  async function commitAt(id: LocalRepositoryId, name: string, signal?: AbortSignal, at?: string) {
    const sha = await git(id, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], {
      signal,
      ...(at ? { at } : {}),
    })
      .then((out) => out.trim())
      .catch((error: unknown) => {
        // Why: A Git that was stopped or never ran says nothing about the commit.
        if (error instanceof CopyGitError && error.exit !== null) return "";
        throw error;
      });
    return COMMIT.test(sha) ? sha : null;
  }

  async function createCopy(id: LocalRepositoryId): Promise<void> {
    const dir = copyPath(id);
    if (existsSync(dir)) return;
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    await chmod(options.root, 0o700);
    await mkdir(dir, { mode: 0o700 });
    try {
      await git(id, ["init", "--quiet", "--bare", "--template=", "--initial-branch=main", dir]);
      for (const [key, value] of [
        ["core.hooksPath", "/dev/null"],
        ["gc.auto", "0"],
        ["maintenance.auto", "false"],
        ["receive.autogc", "false"],
        ["receive.fsckObjects", "true"],
        ["uploadpack.allowFilter", "true"],
        ["uploadpack.allowAnySHA1InWant", "true"],
        ["uploadpack.hideRefs", "refs/paws"],
        // Why: A new VM fetches the checkpoint of a stopped run by its name, as it does from a host.
        ["uploadpack.hideRefs", "!refs/paws/checkpoints"],
      ] as const)
        await git(id, ["config", "--add", key, value]);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  // Security: The files are never written out, so no filter of the branch can run.
  async function contentRefusal(
    id: LocalRepositoryId,
    at: string,
    commit: string,
    signal?: AbortSignal,
  ): Promise<FolderRefusal | null> {
    try {
      const listed = await git(id, ["ls-tree", "-r", "-z", "--full-tree", commit], { signal, at });
      const attributes = new Set<string>();
      for (const entry of listed.split("\0")) {
        const tab = entry.indexOf("\t");
        const [mode, , object] = entry.slice(0, tab).split(" ");
        const file = entry.slice(tab + 1);
        if (mode === "160000" || file === ".gitmodules") return "submodules";
        if (mode !== "120000" && object && /(?:^|\/)\.gitattributes$/.test(file))
          attributes.add(object);
      }
      if (attributes.size === 0) return null;
      const input = `${[...attributes].join("\n")}\n`;
      const most = ATTRIBUTES_MAX_BYTES;
      const texts = await git(id, ["cat-file", "--batch"], { signal, at, input, most });
      return usesLargeFileStorage(texts) ? "large_file_storage" : null;
    } catch (error) {
      if (error instanceof CopyGitError) return error.tooLarge ? "too_large" : "damaged";
      throw error;
    }
  }

  /* Security: The commits first go into a repository of their own. What Paws refuses never reaches
   * the copy, where a runner could ask for it.
   */
  async function bundled(
    folder: Folder,
    temp: string,
    check: FolderCheck & { usable: true },
    signal?: AbortSignal,
  ): Promise<string | null> {
    const { id, path } = folder;
    const bundle = join(temp, "folder.bundle");
    const at = { path, cwd: temp, signal };
    const branch = `refs/heads/${check.branch}`;
    const create = (without: string[]) =>
      folderGit(at, ["bundle", "create", "--quiet", bundle, branch, ...without]);
    const known = await commitAt(id, COPY_BRANCH, signal);
    const shared =
      known !== null &&
      (await folderGit(at, ["rev-parse", "--verify", "--quiet", `${known}^{commit}`]).then(
        () => true,
        () => false,
      ));
    signal?.throwIfAborted();
    try {
      if (shared) await create([`^${known}`]).catch(() => create([]));
      else await create([]);
      const incoming = join(temp, "incoming.git");
      await git(id, ["init", "--quiet", "--bare", "--template=", incoming], {
        signal,
        at: incoming,
      });
      await writeFile(
        join(incoming, "objects/info/alternates"),
        `${join(copyPath(id), "objects")}\n`,
      );
      await fetchInto(id, bundle, `+${branch}:${INCOMING}`, { signal, at: incoming });
      return incoming;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof CopyGitError || error instanceof FolderGitError) return null;
      throw error;
    }
  }

  const fetchInto = (id: LocalRepositoryId, from: string, refs: string, more: More) =>
    git(
      id,
      [
        ...["-c", "transfer.fsckObjects=true", "-c", "protocol.file.allow=always"],
        ...UNTIDY.flatMap((name) => ["-c", `fetch.fsck.${name}=ignore`]),
        ...["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no"],
        ...[from, refs],
      ],
      more,
    );

  async function bring(
    folder: Folder,
    temp: string,
    check: FolderCheck & { usable: true },
    signal?: AbortSignal,
  ): Promise<FolderCheck | null> {
    const { id } = folder;
    const { head } = check;
    if ((await commitAt(id, COPY_BRANCH, signal)) === head) return check;
    const checked = `refs/paws/copied/${head}`;
    if (!(await commitAt(id, checked, signal))) {
      const incoming = await bundled(folder, temp, check, signal);
      // Security: The folder can change while Git reads it. Only a folder that still passes counts.
      const again = await look(folder, temp, signal);
      if (!again.usable) return again;
      if (again.head !== head) return null;
      if (!incoming) return refused("damaged");
      if ((await commitAt(id, INCOMING, signal, incoming)) !== head) return null;
      const reason = await contentRefusal(id, incoming, head, signal);
      if (reason) return refused(reason);
      try {
        // Invariant: The owner can rewrite the branch, and work that started before still needs its commits.
        await fetchInto(id, `file://${incoming}`, `+${INCOMING}:${checked}`, { signal });
      } catch (error) {
        if (error instanceof CopyGitError) return refused("damaged");
        throw error;
      }
    }
    await git(id, ["update-ref", COPY_BRANCH, head], { signal });
    return check;
  }

  const look = (folder: Folder, temp: string, signal?: AbortSignal) =>
    checkFolder({
      path: folder.path,
      branch: folder.branch,
      cwd: temp,
      uid: options.uid,
      signal,
    });

  async function read(folder: Folder, signal?: AbortSignal): Promise<FolderCheck> {
    for (let tries = 0; tries < TRIES; tries += 1) {
      const temp = await gitTempDirectory("paws-folder-");
      try {
        const check = await look(folder, temp, signal);
        if (!check.usable) return check;
        await createCopy(folder.id);
        const brought = await bring(folder, temp, check, signal);
        if (brought) return brought;
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
    throw new Error("The registered folder kept changing while Paws read it.");
  }

  // Invariant: One thing at a time on a folder, so a reader never meets a half-written branch.
  function inTurn<T>(id: LocalRepositoryId, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(id) ?? Promise.resolve()).then(work);
    const settled = next
      .catch(() => undefined)
      .then(() => {
        if (queues.get(id) === settled) queues.delete(id);
      });
    queues.set(id, settled);
    return next;
  }

  return {
    path: copyPath,
    exists: (id: RepositoryId) => existsSync(copyPath(id)),
    git,
    commitAt,
    inTurn,
    look,
    /* Security: Checks the folder again, then brings the branch's new commits into the copy. */
    read(folder: Folder, signal?: AbortSignal): Promise<FolderCheck> {
      const next = inTurn(folder.id, async () => {
        signal?.throwIfAborted();
        return read(folder, signal);
      });
      return unlessAborted(next, signal);
    },
    async discard(id: LocalRepositoryId): Promise<void> {
      await rm(copyPath(id), { recursive: true, force: true });
    },
  };
}
