import { createHash } from "node:crypto";
import { isTransient } from "../core";
import { journalCaught } from "../journal";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { compareChangedPaths, readTree, repositoryGet } from "./compare";
import { GitHubHttpError, type GitHubClient } from "./types";

export type GitHubGitRepository = {
  client: GitHubClient;
  owner: string;
  repo: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
};

export type GitHubBlobCache = {
  get(sha: string): Promise<Uint8Array | null>;
  put(sha: string, bytes: Uint8Array): Promise<void>;
};

type Entry = Awaited<ReturnType<typeof readTree>>[number];
type Failure = {
  ok: false;
  stderr: string;
  kind?: "not_found" | "invalid" | "unavailable";
  retryAfterMs?: number;
};
type Comparison = { ok: true; mergeBase: string; status: string } | Failure;

class InvalidBlob extends Error {}

export type GitHubGitReader = {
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
  compare(repo: string, base: string, head: string): Promise<Comparison>;
  mergeView(
    repo: string,
    main: string,
    head: string,
  ): Promise<{ ok: true; commit: string; both: string[] } | Failure>;
  resolveCommit(
    repo: string,
    rev: string,
  ): Promise<{ sha: string } | { sha: null; outcome: string; repository?: string }>;
};

const NOT_LOADED = "not read from GitHub yet";
const MAX_TREES = 32;

export function createGitHubGitReader(options: {
  locate(repo: string): GitHubGitRepository | null | Promise<GitHubGitRepository | null>;
  blobs?: GitHubBlobCache;
  timeoutMs?: number;
  signal?: AbortSignal;
}): GitHubGitReader {
  const mains = new Map<string, string>();
  const trees = new Map<string, Entry[]>();
  const blobs = new Map<string, Uint8Array>();
  const wanted = new Map<string, { trees: Set<string>; blobs: Set<string> }>();
  const want = (repo: string) => {
    let entry = wanted.get(repo);
    if (!entry) wanted.set(repo, (entry = { trees: new Set(), blobs: new Set() }));
    return entry;
  };
  const get = async (target: GitHubGitRepository, suffix: string) =>
    repositoryGet({
      client: target.client,
      token: await acquireOperationToken(target, "pr"),
      owner: target.owner,
      repo: target.repo,
      signal: AbortSignal.any([
        AbortSignal.timeout(options.timeoutMs ?? 60_000),
        ...(options.signal ? [options.signal] : []),
      ]),
    })(suffix);
  const compare = async (
    target: GitHubGitRepository,
    base: string,
    head: string,
  ): Promise<Comparison> => {
    const compared = await get(target, `/compare/${base}...${head}?per_page=1`);
    const sha = (compared.merge_base_commit as { sha?: unknown } | undefined)?.sha;
    if (typeof sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha))
      return { ok: false, stderr: "the compare has no merge base" };
    return { ok: true, mergeBase: sha.toLowerCase(), status: String(compared.status ?? "") };
  };
  const loadTree = (target: GitHubGitRepository, commit: string) =>
    readTree((suffix) => get(target, suffix), commit);
  const loadBlob = async (target: GitHubGitRepository, sha: string) => {
    const cached = await options.blobs?.get(sha);
    if (cached) return cached;
    const body = await get(target, `/git/blobs/${sha}`);
    if (body.encoding !== "base64" || typeof body.content !== "string")
      throw new InvalidBlob(`blob ${sha.slice(0, 7)} has no base64 content`);
    const bytes = new Uint8Array(Buffer.from(body.content, "base64"));
    await options.blobs?.put(sha, bytes);
    return bytes;
  };
  const treeAt = async (target: GitHubGitRepository, repo: string, commit: string) => {
    const cached = trees.get(`${repo}\0${commit}`);
    if (cached) return cached;
    const tree = await loadTree(target, commit);
    trees.set(`${repo}\0${commit}`, tree);
    return tree;
  };
  const failure = (caught: unknown): Failure => ({
    ok: false,
    stderr: caught instanceof Error ? caught.message : String(caught),
  });
  const readFailure = (caught: unknown): Failure => {
    if (caught instanceof GitHubHttpError) {
      const { status, retryAfterMs } = caught;
      return {
        ok: false,
        kind:
          status === 404
            ? "not_found"
            : isTransient(caught)
              ? "unavailable"
              : "invalid",
        stderr: `HTTP ${status}`,
        retryAfterMs,
      };
    }
    return {
      ...failure(caught),
      kind: caught instanceof InvalidBlob ? "invalid" : "unavailable",
      stderr: caught instanceof InvalidBlob ? caught.message : "network error or timeout",
    };
  };
  return {
    async fetchOriginMain(repo) {
      const target = await options.locate(repo);
      if (!target) return { ok: false, stderr: `${repo} is not a GitHub repository Paws reads` };
      try {
        const body = await get(target, "/git/ref/heads/main");
        const object = body.object as { sha?: unknown; type?: unknown } | undefined;
        if (object?.type !== "commit" || typeof object.sha !== "string")
          return { ok: false, stderr: "refs/heads/main is not a commit" };
        const commit = object.sha.toLowerCase();
        mains.set(repo, commit);
        return { ok: true, commit };
      } catch (caught) {
        return readFailure(caught);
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
      const target = await options.locate(repo);
      if (!pending || !target || (!pending.trees.size && !pending.blobs.size)) return false;
      try {
        for (const commit of pending.trees) {
          trees.set(`${repo}\0${commit}`, await loadTree(target, commit));
          for (const key of trees.keys()) if (trees.size > MAX_TREES) trees.delete(key);
        }
        for (const sha of pending.blobs) blobs.set(sha, await loadBlob(target, sha));
        return true;
      } catch (caught) {
        journalCaught(caught, "github.gitReader.fill", null);
        return readFailure(caught);
      }
    },
    mainCommit: (repo) => mains.get(repo),
    async resolveCommit(repo, rev) {
      if (!/^[0-9a-f]{40}$/i.test(rev)) return { sha: null, outcome: "not a commit id" };
      const target = await options.locate(repo);
      if (!target) return { sha: null, outcome: "no GitHub access" };
      const repository = `${target.owner}/${target.repo}`;
      try {
        const body = await get(target, `/commits/${rev}`);
        const sha = typeof body.sha === "string" ? body.sha.toLowerCase() : null;
        return sha === rev.toLowerCase()
          ? { sha }
          : { sha: null, outcome: "not found", repository };
      } catch (caught) {
        journalCaught(caught, "github.gitReader.resolveCommit", null);
        const text = caught instanceof Error ? caught.message : "";
        const status = /status (\d{3})/.exec(text)?.[1];
        const outcome =
          status === "404" || status === "422" ? "not found" : `error: ${status ?? "unreachable"}`;
        return { sha: null, outcome, repository };
      }
    },
    async changedPaths(repo, base, head) {
      const target = await options.locate(repo);
      if (!target) return null;
      try {
        const compared = await compareChangedPaths(
          (suffix) => get(target, suffix),
          base,
          head,
          (commit) => treeAt(target, repo, commit),
        );
        return { ok: true, paths: compared.paths };
      } catch (caught) {
        return caught instanceof GitHubHttpError || isTransient(caught)
          ? readFailure(caught)
          : failure(caught);
      }
    },
    async compare(repo, base, head) {
      try {
        const target = await options.locate(repo);
        if (!target) return { ok: false, stderr: "GitHub repository is unavailable" };
        return await compare(target, base, head);
      } catch (caught) {
        return failure(caught);
      }
    },
    async mergeView(repo, main, head) {
      const target = await options.locate(repo);
      if (!target) return { ok: false, stderr: `${repo} is not a GitHub repository Paws reads` };
      try {
        const compared = await compare(target, main, head);
        if (!compared.ok) return compared;
        const [atBase, atMain, atHead] = await Promise.all(
          [compared.mergeBase, main, head].map(async (commit) => {
            const entries = await treeAt(target, repo, commit);
            return new Map(entries.map((entry) => [entry.path, entry]));
          }),
        );
        const same = (left?: Entry, right?: Entry) =>
          left?.object === right?.object && left?.mode === right?.mode;
        const merged: Entry[] = [];
        const both: string[] = [];
        for (const path of new Set([...atBase!.keys(), ...atMain!.keys(), ...atHead!.keys()])) {
          const onMain = !same(atBase!.get(path), atMain!.get(path));
          const onHead = !same(atBase!.get(path), atHead!.get(path));
          if (onMain && onHead) both.push(path);
          const entry = onHead && !onMain ? atHead!.get(path) : atMain!.get(path);
          if (entry) merged.push(entry);
        }
        merged.sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
        );
        const commit = createHash("sha256").update(`merge\0${main}\0${head}`).digest("hex");
        trees.set(`${repo}\0${commit}`, merged);
        return { ok: true, commit, both: both.sort() };
      } catch (caught) {
        return failure(caught);
      }
    },
  };
}
