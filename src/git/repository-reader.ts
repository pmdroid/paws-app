import { createHash } from "node:crypto";
import { isLocalRepository, isTransient, retryAfterMs } from "../core";
import { journalCaught } from "../journal";
import {
  isAbsentFromRepository,
  readRepositoryCopy,
  type RepositoryCopy,
  type RepositorySource,
} from "./repository-copy";

type BlobCache = {
  get(sha: string): Promise<Uint8Array | null>;
  put(sha: string, bytes: Uint8Array): Promise<void>;
};

type Entry = { mode: string; object: string; path: string };
type Failure = {
  ok: false;
  stderr: string;
  kind?: "not_found" | "invalid" | "unavailable";
  retryAfterMs?: number;
};

export type RepositoryReader = {
  fetchOriginMain(repo: string): Promise<{ ok: true; commit: string } | Failure>;
  lsRemoteOriginMain(repo: string): Promise<{ ok: true; stdout: string } | Failure>;
  listBlobs(
    repo: string,
    commit: string,
    prefix: string,
  ): Promise<{ ok: true; blobs: Entry[] } | Failure>;
  readBlob(repo: string, object: string): Promise<{ ok: true; bytes: Uint8Array } | Failure>;
  fill(repo: string): Promise<boolean | Failure>;
  mainCommit(repo: string): string | undefined;
  changedPaths(
    repo: string,
    base: string,
    head: string,
  ): Promise<{ ok: true; paths: string[] } | Failure | null>;
  compare(
    repo: string,
    base: string,
    head: string,
  ): Promise<{ ok: true; mergeBase: string; status: string } | Failure>;
  mergeView(
    repo: string,
    main: string,
    head: string,
  ): Promise<{ ok: true; commit: string; both: string[] } | Failure>;
  resolveCommit(
    repo: string,
    rev: string,
  ): Promise<
    { sha: string } | { sha: null; outcome: string; repository?: string; unreachable?: true }
  >;
};

const NOT_LOADED = "not read from the repository yet";
const MAX_TREES = 32;

/* Why: The same reads as from a mirror, for a Paws that keeps no mirror. A read that needs a tree or
 * a file it doesn't have yet asks for it, and `fill` reads what was asked for.
 */
export function createRepositoryReader(options: {
  locate(repo: string): RepositorySource | null | Promise<RepositorySource | null>;
  blobs?: BlobCache;
  signal?: AbortSignal;
}): RepositoryReader {
  const mains = new Map<string, string>();
  const trees = new Map<string, Entry[]>();
  const blobs = new Map<string, Uint8Array>();
  const wanted = new Map<string, { trees: Set<string>; blobs: Set<string> }>();
  const want = (repo: string) => {
    let entry = wanted.get(repo);
    if (!entry) wanted.set(repo, (entry = { trees: new Set(), blobs: new Set() }));
    return entry;
  };
  const reading = <T>(source: RepositorySource, read: (copy: RepositoryCopy) => Promise<T>) =>
    readRepositoryCopy(source, options.signal, read);
  const keep = (key: string, tree: Entry[]) => {
    trees.set(key, tree);
    for (const oldest of trees.keys()) if (trees.size > MAX_TREES) trees.delete(oldest);
    return tree;
  };
  const treeAt = async (copy: RepositoryCopy, repo: string, commit: string) => {
    const key = `${repo}\0${commit}`;
    const known = trees.get(key);
    if (known) return known;
    await copy.readCommits([commit]);
    await copy.readTrees([commit]);
    return keep(key, parseTree(await copy.git(["ls-tree", "-r", "-z", commit])));
  };
  const loadBlobs = async (
    copy: RepositoryCopy,
    objects: readonly string[],
    cache: BlobCache | undefined,
  ) => {
    const absent: string[] = [];
    for (const object of objects) {
      const cached = await cache?.get(object);
      if (cached) blobs.set(object, cached);
      else absent.push(object);
    }
    const read = await copy.readBlobs(absent);
    for (const [index, object] of absent.entries()) {
      blobs.set(object, read[index]!);
      await cache?.put(object, read[index]!);
    }
  };
  const unlocated = (repo: string): Failure => ({
    ok: false,
    stderr: `${repo} is not a repository Paws reads`,
  });
  return {
    async fetchOriginMain(repo) {
      const source = await options.locate(repo);
      if (!source) return unlocated(repo);
      try {
        const commit = await reading(source, (copy) => copy.readMain());
        mains.set(repo, commit);
        return { ok: true, commit };
      } catch (caught) {
        return failure(caught);
      }
    },
    async lsRemoteOriginMain(repo) {
      const commit = mains.get(repo);
      if (commit === undefined) return { ok: false, stderr: "refs/heads/main was not read" };
      return { ok: true, stdout: `${commit}\trefs/heads/main\n` };
    },
    async listBlobs(repo, commit, prefix) {
      const tree = trees.get(`${repo}\0${commit}`);
      if (!tree) {
        want(repo).trees.add(commit);
        return { ok: false, stderr: NOT_LOADED };
      }
      return {
        ok: true,
        blobs: prefix
          ? tree.filter((entry) => entry.path === prefix || entry.path.startsWith(`${prefix}/`))
          : tree,
      };
    },
    async readBlob(repo, object) {
      const bytes = blobs.get(object);
      if (bytes) return { ok: true, bytes };
      want(repo).blobs.add(object);
      return { ok: false, stderr: NOT_LOADED };
    },
    async fill(repo) {
      const pending = wanted.get(repo);
      wanted.delete(repo);
      const source = await options.locate(repo);
      if (!pending || !source || (!pending.trees.size && !pending.blobs.size)) return false;
      try {
        await reading(source, async (copy) => {
          for (const commit of pending.trees) await treeAt(copy, repo, commit);
          // Why: A folder's files are on this computer, so the database needs no second copy of them.
          const cache = isLocalRepository(source.repository) ? undefined : options.blobs;
          await loadBlobs(copy, [...pending.blobs], cache);
        });
        return true;
      } catch (caught) {
        journalCaught(caught, "git.repositoryReader.fill", null);
        return failure(caught);
      }
    },
    mainCommit: (repo) => mains.get(repo),
    async resolveCommit(repo, rev) {
      if (!/^[0-9a-f]{40}$/i.test(rev)) return { sha: null, outcome: "not a commit id" };
      const source = await options.locate(repo);
      if (!source) return { sha: null, outcome: "no GitHub access" };
      const { repository } = source;
      try {
        await reading(source, (copy) => copy.readCommits([rev]));
        return { sha: rev.toLowerCase() };
      } catch (caught) {
        journalCaught(caught, "git.repositoryReader.resolveCommit", null);
        return failure(caught).kind === "not_found"
          ? { sha: null, outcome: "not found", repository }
          : { sha: null, outcome: "error: unreachable", repository, unreachable: true };
      }
    },
    async changedPaths(repo, base, head) {
      const source = await options.locate(repo);
      if (!source) return null;
      try {
        const paths = await reading(source, async (copy) => {
          const from = await copyMergeBase(copy, base, head);
          return copyChangedPaths(copy, from, head);
        });
        return { ok: true, paths };
      } catch (caught) {
        return failure(caught);
      }
    },
    async compare(repo, base, head) {
      const source = await options.locate(repo);
      if (!source) return unlocated(repo);
      try {
        const mergeBase = await reading(source, (copy) => copyMergeBase(copy, base, head));
        const ahead = mergeBase === base.toLowerCase();
        const behind = mergeBase === head.toLowerCase();
        const status = ahead ? (behind ? "identical" : "ahead") : behind ? "behind" : "diverged";
        return { ok: true, mergeBase, status };
      } catch (caught) {
        return failure(caught);
      }
    },
    async mergeView(repo, main, head) {
      const source = await options.locate(repo);
      if (!source) return unlocated(repo);
      try {
        const [atBase, atMain, atHead] = await reading(source, async (copy) => {
          const sides: Map<string, Entry>[] = [];
          for (const commit of [await copyMergeBase(copy, main, head), main, head])
            sides.push(
              new Map((await treeAt(copy, repo, commit)).map((entry) => [entry.path, entry])),
            );
          return sides;
        });
        const merged: Entry[] = [];
        const both: string[] = [];
        for (const path of new Set([...atBase!.keys(), ...atMain!.keys(), ...atHead!.keys()])) {
          const onMain = !sameEntry(atBase!.get(path), atMain!.get(path));
          const onHead = !sameEntry(atBase!.get(path), atHead!.get(path));
          if (onMain && onHead) both.push(path);
          const entry = onHead && !onMain ? atHead!.get(path) : atMain!.get(path);
          if (entry) merged.push(entry);
        }
        const commit = createHash("sha256").update(`merge\0${main}\0${head}`).digest("hex");
        keep(`${repo}\0${commit}`, merged.sort(byPath));
        return { ok: true, commit, both: both.sort() };
      } catch (caught) {
        return failure(caught);
      }
    },
  };
}

export async function copyMergeBase(
  copy: RepositoryCopy,
  base: string,
  head: string,
): Promise<string> {
  await copy.readCommits([base, head]);
  const found = await copy.git(["merge-base", base, head]).catch(() => "");
  if (!found) throw new Error(`${base.slice(0, 7)} and ${head.slice(0, 7)} share no commit`);
  return found.trim();
}

/* Invariant: A renamed file counts as both of its paths. */
export async function copyChangedPaths(
  copy: RepositoryCopy,
  from: string,
  to: string,
  options: string[] = [],
): Promise<string[]> {
  await copy.readCommits([from, to]);
  await copy.readTrees([from, to]);
  const listed = await copy.git([
    ...["diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "-z", ...options],
    ...[from, to, "--"],
  ]);
  return listed.split("\0").filter(Boolean).sort();
}

function parseTree(listed: string): Entry[] {
  return listed
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
      return { mode, object, path: line.slice(tab + 1) };
    })
    .sort(byPath);
}

const byPath = (left: Entry, right: Entry) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

const sameEntry = (left?: Entry, right?: Entry) =>
  left?.object === right?.object && left?.mode === right?.mode;

function failure(caught: unknown): Failure {
  const stderr = caught instanceof Error ? caught.message : String(caught);
  const retryAfter = retryAfterMs(caught);
  return {
    ok: false,
    kind: isTransient(caught)
      ? "unavailable"
      : isAbsentFromRepository(caught)
        ? "not_found"
        : "invalid",
    stderr,
    ...(retryAfter === null ? {} : { retryAfterMs: retryAfter }),
  };
}
