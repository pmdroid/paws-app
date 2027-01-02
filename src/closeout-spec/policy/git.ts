import { sha256Hex } from "./canonical";

export type GitBlob = {
  mode: string;
  object: string;
  path: string;
  size?: number;
};

export type PolicyReadError = {
  kind?: "not_found" | "invalid" | "unavailable";
  retryAfterMs?: number;
};

export type GitFailure = { ok: false; stderr: string } & PolicyReadError;

export class PolicyReadUnavailable extends Error {
  override readonly name = "PolicyFetchError";

  constructor(
    message: string,
    readonly retryAfterMs?: number,
    readonly path = ".agents/closeout.yaml",
    readonly cached = false,
    readonly unread = false,
  ) {
    super(message);
  }
}

export type CommitLookup =
  | { sha: string }
  | { sha: null; outcome: string; repository?: string; unreachable?: true };

export type GitReader = {
  fetchOriginMain(repo: string): Promise<{ ok: true; commit: string } | GitFailure>;
  lsRemoteOriginMain(repo: string): Promise<{ ok: true; stdout: string } | GitFailure>;
  listBlobs(
    repo: string,
    commit: string,
    prefix: string,
  ): Promise<{ ok: true; blobs: GitBlob[] } | GitFailure>;
  readBlob(repo: string, object: string): Promise<{ ok: true; bytes: Uint8Array } | GitFailure>;
  fill?(repo: string): Promise<boolean | GitFailure>;
  mainCommit?(repo: string): string | undefined;
  resolveCommit?(repo: string, rev: string): Promise<CommitLookup>;
  changedPaths?(
    repo: string,
    base: string,
    head: string,
  ): Promise<{ ok: true; paths: string[] } | GitFailure | null>;
  compare?(
    repo: string,
    base: string,
    head: string,
  ): Promise<{ ok: true; status: string } | GitFailure>;
  mergeView?(
    repo: string,
    main: string,
    head: string,
  ): Promise<{ ok: true; commit: string; both: string[] } | GitFailure>;
};

export type FakeGitReader = GitReader & {
  calls: string[];
  commit: string;
  fetchError: string | undefined;
  remoteError: string | undefined;
  remoteStdout: string | undefined;
  listError: string | undefined;
  readError: string | undefined;
  put(path: string, contents: string | Uint8Array, mode?: string): void;
};

type StoredBlob = { mode: string; object: string; path: string; bytes: Uint8Array };

const encoder = new TextEncoder();

export function createFakeGitReader(
  files: Record<string, string | Uint8Array> = {},
  commit = "a".repeat(40),
): FakeGitReader {
  const stored = new Map<string, StoredBlob>();
  const git: FakeGitReader = {
    calls: [],
    commit,
    fetchError: undefined,
    remoteError: undefined,
    remoteStdout: undefined,
    listError: undefined,
    readError: undefined,
    put(path, contents, mode = "100644") {
      const bytes = typeof contents === "string" ? encoder.encode(contents) : contents;
      stored.set(path, { path, mode, bytes, object: sha256Hex(bytes) });
    },
    async fetchOriginMain(repo) {
      git.calls.push(`fetch ${repo}`);
      if (git.fetchError !== undefined) return { ok: false, stderr: git.fetchError };
      return { ok: true, commit: git.commit };
    },
    async lsRemoteOriginMain(repo) {
      git.calls.push(`ls-remote ${repo}`);
      if (git.remoteError !== undefined) return { ok: false, stderr: git.remoteError };
      const stdout = git.remoteStdout ?? `${git.commit}\trefs/heads/main\n`;
      return { ok: true, stdout };
    },
    async listBlobs(repo, listedCommit, prefix) {
      git.calls.push(`ls-tree ${repo} ${listedCommit} ${prefix}`);
      if (git.listError !== undefined) return { ok: false, stderr: git.listError };
      const blobs: GitBlob[] = [];
      for (const blob of stored.values()) {
        if (prefix === "" || blob.path === prefix || blob.path.startsWith(`${prefix}/`)) {
          blobs.push({ mode: blob.mode, object: blob.object, path: blob.path });
        }
      }
      blobs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      return { ok: true, blobs };
    },
    async readBlob(repo, object) {
      git.calls.push(`cat-file ${repo} ${object}`);
      if (git.readError !== undefined) return { ok: false, stderr: git.readError };
      for (const blob of stored.values()) {
        if (blob.object === object) return { ok: true, bytes: blob.bytes };
      }
      return { ok: false, stderr: "fatal: Not a valid object name" };
    },
  };
  for (const [path, contents] of Object.entries(files)) git.put(path, contents);
  return git;
}
