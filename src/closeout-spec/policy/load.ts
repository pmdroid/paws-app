import { join } from "node:path";
import { readFileSync } from "node:fs";
import { REPOSITORY_CONFIG_PATH } from "../../repository-config";
import type {
  DecisionWarning,
  PolicyLoadResult,
  PublishedEvidence,
  ResolvedPolicy,
  ResolvedPolicyPresent,
} from "../types";
import { blockReason } from "../types";
import { decodeUtf8, tryParseYamlValue } from "./document";
import type { GitBlob, GitReader, PolicyReadError } from "./git";
import { repoPath } from "./paths";
import {
  enqueuePolicyPaths,
  loadHomePolicy,
  loadMemoryPolicy,
  PUBLIC_POLICY_PATH,
  readRepositoryChecks,
  type PolicyFault,
  type TreePolicy,
  unknownKeysWarning,
} from "./resolve";

export type PolicyLoadOutcome =
  | { ok: true; policy: ResolvedPolicy; warnings: DecisionWarning[] }
  | Extract<PolicyLoadResult, { ok: false }>;

export type LoadPolicyInput = {
  repo: string;
  git: GitReader;
};

export async function loadPolicy(input: LoadPolicyInput): Promise<PolicyLoadOutcome> {
  const confirmed = await confirmedOriginMain(input);
  if (!confirmed.ok) return { ...blocked("repo", confirmed.message, confirmed), unread: true };
  const staged = await filled(input, () => materialize(input.git, input.repo, confirmed.commit));
  if (!staged.ok)
    return blocked(
      "repo",
      staged.message,
      staged,
      staged.unread && !staged.kind ? undefined : confirmed.commit,
    );
  const loaded = loadMemoryPolicy(staged.files);
  if (!loaded.ok) return blocked("repo", loaded.message, loaded, confirmed.commit);
  if (loaded.absent) return { ok: true, policy: ABSENT_POLICY, warnings: [] };
  return {
    ok: true,
    policy: present("repo", loaded.policy),
    warnings: policyWarnings(loaded.policy),
  };
}

export type PolicyFilesLoad =
  | { ok: true; absent: true }
  | {
      ok: true;
      absent: false;
      digest: string;
      files: ReadonlyMap<string, Uint8Array>;
      published?: readonly PublishedEvidence[];
      rulecheckMode?: "shadow" | "enforce";
    }
  | { ok: false; message: string; unavailable?: true; probes?: boolean };

export async function loadPolicyFiles(input: LoadPolicyInput): Promise<PolicyFilesLoad> {
  const staged = await originMainFiles(input);
  if (!staged.ok)
    return { ...staged, ...(staged.kind === "unavailable" ? { unavailable: true } : {}) };
  const loaded = loadMemoryPolicy(staged.files);
  if (!loaded.ok) return loaded;
  if (loaded.absent) return { ok: true, absent: true };
  return { ok: true, absent: false, digest: loaded.policy.digest, files: staged.files };
}

export function treeFiles(root: string): PolicyFilesLoad {
  const loaded = loadHomePolicy(root);
  if (!loaded.ok || loaded.absent) return loaded;
  return {
    ok: true,
    absent: false,
    digest: loaded.policy.digest,
    files: new Map(
      loaded.policy.files.map((file) => [
        file.path,
        new Uint8Array(readFileSync(join(root, file.path))),
      ]),
    ),
  };
}

export const ROOT_FILE_MAX_BYTES = 65_536;

export type RootFilesLoad =
  | { ok: true; files: ReadonlyMap<string, Uint8Array> }
  | { ok: false; message: string };

export async function loadRootFilesAt(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
  names: readonly string[],
): Promise<RootFilesLoad> {
  const files = new Map<string, Uint8Array>();
  for (const name of names) {
    if (name.includes("/") || repoPath(name) === undefined)
      return { ok: false, message: `not a repository-root file: ${name}` };
    const read = await loadFileAt(input, commit, name);
    if (!read.ok) return read;
    if (read.bytes !== null) files.set(name, read.bytes);
  }
  return { ok: true, files };
}

export type FileFault = { ok: false; message: string; unread?: true; unusable?: true };

export async function loadFileAt(
  input: { repo: string; git: Pick<GitReader, "listBlobs" | "readBlob"> },
  commit: string,
  path: string,
): Promise<{ ok: true; bytes: Uint8Array | null } | FileFault> {
  if (repoPath(path) === undefined) return { ok: false, message: `not a repository file: ${path}` };
  const listed = await input.git.listBlobs(input.repo, commit, path);
  if (!listed.ok) return { ok: false, message: `could not read ${path}`, unread: true };
  const blob = listed.blobs.find((entry) => entry.path === path);
  if (blob === undefined) {
    if (listed.blobs.length > 0)
      return { ok: false, message: `${path} is not a file`, unusable: true };
    return { ok: true, bytes: null };
  }
  if (!regularMode(blob.mode))
    return { ok: false, message: `${path} is not a file`, unusable: true };
  const read = await input.git.readBlob(input.repo, blob.object);
  if (!read.ok) return { ok: false, message: `could not read ${path}`, unread: true };
  if (read.bytes.byteLength > ROOT_FILE_MAX_BYTES)
    return {
      ok: false,
      message: `${path} is larger than ${ROOT_FILE_MAX_BYTES} bytes`,
      unusable: true,
    };
  return { ok: true, bytes: read.bytes };
}

export async function loadCommitPolicy(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
): Promise<
  { ok: true; policy: TreePolicy | null } | { ok: false; message: string; probes?: boolean }
> {
  if (!isSha(commit.toLowerCase())) return { ok: false, message: "not a commit" };
  const staged = await materialize(input.git, input.repo, commit.toLowerCase());
  if (!staged.ok) return staged;
  const loaded = loadMemoryPolicy(staged.files);
  if (!loaded.ok) return loaded;
  return { ok: true, policy: loaded.absent ? null : loaded.policy };
}

async function originMainFiles(input: LoadPolicyInput) {
  const confirmed = await confirmedOriginMain(input);
  if (!confirmed.ok) return confirmed;
  return filled(input, () => materialize(input.git, input.repo, confirmed.commit));
}

export async function filled<T extends { ok: boolean }>(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  read: () => Promise<T>,
): Promise<T & PolicyReadError> {
  for (;;) {
    const result = await read();
    if (result.ok) return result;
    const fill = await input.git.fill?.(input.repo);
    if (!fill) return result;
    if (fill !== true)
      return {
        ...result,
        kind: fill.kind,
        retryAfterMs: fill.retryAfterMs,
        ...(fill.kind === "unavailable" ? { message: fill.stderr, stderr: fill.stderr } : {}),
      };
  }
}

export async function confirmedOriginMain(
  input: Pick<LoadPolicyInput, "repo" | "git">,
): Promise<{ ok: true; commit: string } | ({ ok: false; message: string } & PolicyReadError)> {
  for (let attempt = 1; ; attempt++) {
    const fetched = await input.git.fetchOriginMain(input.repo);
    if (!fetched.ok)
      return {
        ok: false,
        kind: fetched.kind,
        retryAfterMs: fetched.retryAfterMs,
        message: fetched.kind === "unavailable" ? fetched.stderr : unavailable(fetched.stderr),
      };
    const commit = fetched.commit.trim().toLowerCase();
    if (!isSha(commit)) return { ok: false, message: "origin/main is unavailable" };
    const listed = await input.git.lsRemoteOriginMain(input.repo);
    if (!listed.ok) return { ok: false, message: unavailable(listed.stderr) };
    const remote = remoteSha(listed.stdout);
    if (remote === undefined) return { ok: false, message: "origin/main is unavailable" };
    if (remote === commit) return { ok: true, commit };
    if (attempt === 3)
      return {
        ok: false,
        message: `origin/main is unavailable (fetched ${commit}, remote ${remote} after 3 attempts)`,
      };
  }
}

const ABSENT_POLICY: ResolvedPolicy = {
  source: "none",
  digest: null,
  entryPath: null,
  setup: [],
  items: [],
  files: [],
};

function present(source: "repo", policy: TreePolicy): ResolvedPolicyPresent {
  const resolved: ResolvedPolicyPresent = {
    source,
    skillFiles: policy.skillFiles,
    digest: policy.digest,
    entryPath: policy.entryPath,
    setup: policy.setup,
    items: policy.items,
    rules: policy.rules,
    files: policy.files,
  };
  if (policy.rules.length > 0) resolved.probeFiles = policy.probeFiles;
  if (policy.retry !== undefined) resolved.retry = policy.retry;
  if (policy.rerun !== undefined) resolved.rerun = policy.rerun;
  if (policy.review_first !== undefined) resolved.review_first = policy.review_first;
  if (policy.profiles !== undefined) resolved.profiles = policy.profiles;
  if (policy.importFiles !== undefined) resolved.importFiles = policy.importFiles;
  return resolved;
}

function policyWarnings(policy: TreePolicy): DecisionWarning[] {
  const warning = unknownKeysWarning(policy);
  return warning === undefined ? [] : [warning];
}

function unavailable(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .find((entry) => entry.trim().length > 0)
    ?.trim();
  if (line === undefined || line.length === 0) return "origin/main is unavailable";
  return `origin/main is unavailable: ${line}`;
}

function remoteSha(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const sha = parts[0]?.toLowerCase();
    const name = parts[1];
    if (sha !== undefined && name === "refs/heads/main" && isSha(sha)) return sha;
  }
  return undefined;
}

function isSha(value: string): boolean {
  return (value.length === 40 || value.length === 64) && /^[0-9a-f]+$/.test(value);
}

const UNREAD_POLICY = {
  ok: false,
  message: "could not read the policy file",
  unread: true,
} as const;

function blocked(
  source: "repo",
  message: string,
  error: PolicyReadError & Partial<PolicyFault>,
  main?: string,
): Extract<PolicyLoadOutcome, { ok: false }> {
  return {
    ok: false,
    source,
    message,
    kind: error.kind ?? "invalid",
    retryAfterMs: error.retryAfterMs,
    main,
    ...(error.config || error.probes ? { config: true } : {}),
    ...(error.unreadable ? { unreadable: true } : {}),
    ...blockReason(error),
  };
}

function regularMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

async function materialize(
  git: GitReader,
  repo: string,
  commit: string,
): Promise<{ ok: true; files: Map<string, Uint8Array> } | PolicyFault> {
  const files = new Map<string, Uint8Array>();
  const pending = [PUBLIC_POLICY_PATH];
  const seen = new Set<string>();
  const probes = new Set<string>();
  while (pending.length > 0) {
    const relative = pending.pop();
    if (relative === undefined) break;
    if (seen.has(relative)) continue;
    seen.add(relative);
    if (repoPath(relative) === undefined) continue;
    const listed = await git.listBlobs(repo, commit, relative);
    if (!listed.ok) return { ...UNREAD_POLICY };
    const blob = listed.blobs.find((entry) => entry.path === relative);
    if (blob === undefined) continue;
    if (blob.mode === "120000" && probes.has(relative))
      return { ok: false, message: `probe is a symlink: ${relative}`, probes: true };
    if (!regularMode(blob.mode))
      return {
        ok: false,
        message: `policy path is not a file: ${relative}`,
        probes: probes.has(relative),
        unreadable: relative === PUBLIC_POLICY_PATH,
      };
    const read = await git.readBlob(repo, blob.object);
    if (!read.ok) return { ...UNREAD_POLICY };
    files.set(relative, read.bytes);
    if (relative.endsWith("/SKILL.md")) {
      const slash = relative.lastIndexOf("/");
      const copied = await copyTree(git, repo, commit, files, relative.slice(0, slash));
      if (!copied.ok) return copied;
    } else if (!probes.has(relative)) {
      const config =
        relative === PUBLIC_POLICY_PATH
          ? await loadFileAt({ repo, git }, commit, REPOSITORY_CONFIG_PATH)
          : { ok: true as const, bytes: null };
      // Why: `unread` is about the policy file, and this is another one.
      if (!config.ok) return { ok: false, message: config.message, config: true, unreadable: true };
      const repository = readRepositoryChecks(config.bytes);
      if (!repository.ok) return repository;
      if (config.bytes !== null && (repository.probes ?? repository.setup) !== undefined)
        files.set(REPOSITORY_CONFIG_PATH, config.bytes);
      const text = decodeUtf8(read.bytes);
      if (text !== undefined) {
        const parsed = tryParseYamlValue(text);
        if (parsed !== undefined) enqueuePolicyPaths(parsed, pending, probes, repository.probes);
      }
    }
  }
  return { ok: true, files };
}

async function copyTree(
  git: GitReader,
  repo: string,
  commit: string,
  files: Map<string, Uint8Array>,
  dir: string,
): Promise<{ ok: true } | { ok: false; message: string; unread?: true }> {
  const listed = await git.listBlobs(repo, commit, dir);
  if (!listed.ok) return { ...UNREAD_POLICY };
  for (const blob of listed.blobs) {
    const stored = await storeSkillBlob(git, repo, files, blob);
    if (!stored.ok) return stored;
  }
  return { ok: true };
}

async function storeSkillBlob(
  git: GitReader,
  repo: string,
  files: Map<string, Uint8Array>,
  blob: GitBlob,
): Promise<{ ok: true } | { ok: false; message: string; unread?: true }> {
  if (blob.mode === "120000")
    return { ok: false, message: `skill file is a symlink: ${blob.path}` };
  if (!regularMode(blob.mode))
    return { ok: false, message: `skill path is not a file: ${blob.path}` };
  const read = await git.readBlob(repo, blob.object);
  if (!read.ok) return { ...UNREAD_POLICY };
  if (repoPath(blob.path) === undefined) {
    return { ok: false, message: `import path is not repository-relative: ${blob.path}` };
  }
  files.set(blob.path, read.bytes);
  return { ok: true };
}
