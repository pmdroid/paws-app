import { journalCaught } from "../../journal";
import { join, resolve } from "node:path";
import { readFileSync, statSync } from "node:fs";
import type {
  DecisionWarning,
  PolicyLoadResult,
  PublishedEvidence,
  ResolvedPolicy,
  ResolvedPolicyPresent,
} from "../types";
import { decodeUtf8, tryParseYamlValue } from "./document";
import type { GitBlob, GitReader } from "./git";
import { repoPath } from "./paths";
import {
  enqueuePolicyPaths,
  loadHomePolicy,
  loadMemoryPolicy,
  PUBLIC_POLICY_PATH,
  type TreePolicy,
  unknownKeysWarning,
} from "./resolve";

/** Decision message when both the remote entry and the global file are absent. */
export const NO_CLOSEOUT_POLICY = "no closeout policy";

export type PolicyLoadOutcome =
  | { ok: true; policy: ResolvedPolicy; warnings: DecisionWarning[] }
  | Extract<PolicyLoadResult, { ok: false }>;

export type LoadPolicyInput = {
  policyRoot?: string;
  /** Candidate repository. Passed to {@link GitReader}. The work tree is not a policy source. */
  repo: string;
  git: GitReader;
  /**
   * Home directory for `~/.agents/closeout.yaml`.
   * When omitted, `env.HOME` is used. An empty string is unset.
   */
  home?: string;
  /** Environment used when `home` is omitted. Defaults to `process.env`. */
  env?: { HOME?: string | undefined };
};

/**
 * Load the acceptance policy for `repo`.
 *
 * The entry is `.agents/closeout.yaml` on `refs/heads/main` of `origin`.
 */
export async function loadPolicy(input: LoadPolicyInput): Promise<PolicyLoadOutcome> {
  if (input.policyRoot !== undefined) return loadLocalPolicy(input.policyRoot);
  const confirmed = await confirmedOriginMain(input);
  if (!confirmed.ok) return blocked("repo", confirmed.message);
  const staged = await filled(input, () => materialize(input.git, input.repo, confirmed.commit));
  if (!staged.ok)
    return staged.message === UNREAD_POLICY
      ? blocked("repo", staged.message)
      : { ok: false, source: "repo", message: staged.message, main: confirmed.commit };
  const loaded = loadMemoryPolicy(staged.files);
  if (!loaded.ok)
    return { ok: false, source: "repo", message: loaded.message, main: confirmed.commit };
  if (loaded.absent) return { ok: true, policy: ABSENT_POLICY, warnings: [] };
  return { ok: true, policy: present("repo", loaded.policy), warnings: keyWarnings(loaded.policy) };
}

export function loadLocalPolicy(policyRoot: string): PolicyLoadOutcome {
  const root = resolve(policyRoot);
  if (!policyRoot.trim() || !isDirectory(root))
    return blocked("local", "local policy root is not a directory");
  const loaded = loadHomePolicy(root);
  if (!loaded.ok) return blocked("local", loaded.message);
  if (loaded.absent)
    return blocked("local", `local policy is missing: ${join(root, PUBLIC_POLICY_PATH)}`);
  return {
    ok: true,
    policy: present("local", loaded.policy, join(root, loaded.policy.entryPath)),
    warnings: [
      {
        code: "local-policy",
        message: `Using configured local policy ${join(root, loaded.policy.entryPath)}.`,
      },
      ...keyWarnings(loaded.policy),
    ],
  };
}

/** `published` is the task's videos and screenshots, which Paws adds for the agent session. */
export type PolicyFilesLoad =
  | { ok: true; absent: true }
  | {
      ok: true;
      absent: false;
      digest: string;
      files: ReadonlyMap<string, Uint8Array>;
      published?: readonly PublishedEvidence[];
    }
  | { ok: false; message: string };

export async function loadPolicyFiles(input: LoadPolicyInput): Promise<PolicyFilesLoad> {
  if (input.policyRoot !== undefined) {
    const root = resolve(input.policyRoot);
    if (!input.policyRoot.trim() || !isDirectory(root))
      return { ok: false, message: "local policy root is not a directory" };
    const local = treeFiles(root);
    return local.ok && local.absent
      ? { ok: false, message: `local policy is missing: ${join(root, PUBLIC_POLICY_PATH)}` }
      : local;
  }
  const staged = await originMainFiles(input);
  if (!staged.ok) return staged;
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

/** Largest repository-root file {@link loadOriginMainRootFiles} reads. */
export const ROOT_FILE_MAX_BYTES = 65_536;

export type RootFilesLoad =
  | { ok: true; files: ReadonlyMap<string, Uint8Array> }
  | { ok: false; message: string };

/**
 * Read the named files at the repository root of `origin/main`, through the
 * same confirmed fetch and `ls-remote` answer as the Closeout policy. The work
 * tree and local refs are not read. A name that is absent is left out of the
 * result. A name that is a symlink, a directory or larger than
 * {@link ROOT_FILE_MAX_BYTES} fails the load.
 */
export async function loadOriginMainRootFiles(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  names: readonly string[],
): Promise<RootFilesLoad> {
  const confirmed = await confirmedOriginMain(input);
  if (!confirmed.ok) return confirmed;
  return filled(input, () => loadRootFilesAt(input, confirmed.commit, names));
}

export async function loadRootFilesAt(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
  names: readonly string[],
): Promise<RootFilesLoad> {
  const files = new Map<string, Uint8Array>();
  for (const name of names) {
    if (name.includes("/") || repoPath(name) === undefined)
      return { ok: false, message: `not a repository-root file: ${name}` };
    const listed = await input.git.listBlobs(input.repo, commit, name);
    if (!listed.ok) return { ok: false, message: `could not read ${name}` };
    const blob = listed.blobs.find((entry) => entry.path === name);
    if (blob === undefined) {
      if (listed.blobs.length > 0) return { ok: false, message: `${name} is not a file` };
      continue;
    }
    if (!regularMode(blob.mode)) return { ok: false, message: `${name} is not a file` };
    const read = await input.git.readBlob(input.repo, blob.object);
    if (!read.ok) return { ok: false, message: `could not read ${name}` };
    if (read.bytes.byteLength > ROOT_FILE_MAX_BYTES)
      return { ok: false, message: `${name} is larger than ${ROOT_FILE_MAX_BYTES} bytes` };
    files.set(name, read.bytes);
  }
  return { ok: true, files };
}

/**
 * The policy committed at `commit` in `repo`, read from local objects only: no fetch, no
 * `ls-remote` and no home fallback. `null` policy means the commit has no entry.
 */
export async function loadCommitPolicy(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
): Promise<{ ok: true; policy: TreePolicy | null } | { ok: false; message: string }> {
  if (!isSha(commit.toLowerCase())) return { ok: false, message: "not a commit" };
  const staged = await materialize(input.git, input.repo, commit.toLowerCase());
  if (!staged.ok) return staged;
  const loaded = loadMemoryPolicy(staged.files);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  return { ok: true, policy: loaded.absent ? null : loaded.policy };
}

async function originMainFiles(
  input: LoadPolicyInput,
): Promise<{ ok: true; files: Map<string, Uint8Array> } | { ok: false; message: string }> {
  const confirmed = await confirmedOriginMain(input);
  if (!confirmed.ok) return confirmed;
  return filled(input, () => materialize(input.git, input.repo, confirmed.commit));
}

export async function filled<T extends { ok: boolean }>(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  read: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const result = await read();
    if (result.ok || !(await input.git.fill?.(input.repo))) return result;
  }
}

/** The `origin/main` commit when the fetch and `ls-remote` name the same one. */
export async function confirmedOriginMain(
  input: Pick<LoadPolicyInput, "repo" | "git">,
): Promise<{ ok: true; commit: string } | { ok: false; message: string }> {
  for (let attempt = 1; ; attempt++) {
    const fetched = await input.git.fetchOriginMain(input.repo);
    if (!fetched.ok) return { ok: false, message: unavailable(fetched.stderr) };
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

function present(
  source: "repo" | "global" | "local",
  policy: TreePolicy,
  entryPath = policy.entryPath,
): ResolvedPolicyPresent {
  const resolved: ResolvedPolicyPresent = {
    source,
    skillFiles: policy.skillFiles,
    digest: policy.digest,
    entryPath,
    setup: policy.setup,
    items: policy.items,
    rules: policy.rules,
    files: policy.files,
  };
  if (policy.rules.length > 0) resolved.probeFiles = policy.probeFiles;
  if (policy.retry !== undefined) resolved.retry = policy.retry;
  if (policy.rerun !== undefined) resolved.rerun = policy.rerun;
  return resolved;
}

function keyWarnings(policy: TreePolicy): DecisionWarning[] {
  const warning = unknownKeysWarning(policy);
  return warning === undefined ? [] : [warning];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (caughtError1) {
    journalCaught(caughtError1, "load.isDirectory", null);
    return false;
  }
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

const UNREAD_POLICY = "could not read the policy file";

function blocked(source: "repo" | "global" | "local", message: string): PolicyLoadOutcome {
  return { ok: false, source, message };
}

function regularMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

async function materialize(
  git: GitReader,
  repo: string,
  commit: string,
): Promise<{ ok: true; files: Map<string, Uint8Array> } | { ok: false; message: string }> {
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
    if (!listed.ok) return { ok: false, message: UNREAD_POLICY };
    const blob = listed.blobs.find((entry) => entry.path === relative);
    if (blob === undefined) continue;
    if (blob.mode === "120000" && probes.has(relative))
      return { ok: false, message: `probe is a symlink: ${relative}` };
    if (!regularMode(blob.mode))
      return { ok: false, message: `policy path is not a file: ${relative}` };
    const read = await git.readBlob(repo, blob.object);
    if (!read.ok) return { ok: false, message: UNREAD_POLICY };
    files.set(relative, read.bytes);
    if (relative.endsWith("/SKILL.md")) {
      const slash = relative.lastIndexOf("/");
      const copied = await copyTree(git, repo, commit, files, relative.slice(0, slash));
      if (!copied.ok) return copied;
    } else if (!probes.has(relative)) {
      const text = decodeUtf8(read.bytes);
      if (text !== undefined) {
        const parsed = tryParseYamlValue(text);
        if (parsed !== undefined) enqueuePolicyPaths(parsed, pending, probes);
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
): Promise<{ ok: true } | { ok: false; message: string }> {
  const listed = await git.listBlobs(repo, commit, dir);
  if (!listed.ok) return { ok: false, message: UNREAD_POLICY };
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
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (blob.mode === "120000")
    return { ok: false, message: `skill file is a symlink: ${blob.path}` };
  if (!regularMode(blob.mode))
    return { ok: false, message: `skill path is not a file: ${blob.path}` };
  const read = await git.readBlob(repo, blob.object);
  if (!read.ok) return { ok: false, message: UNREAD_POLICY };
  if (repoPath(blob.path) === undefined) {
    return { ok: false, message: `import path is not repository-relative: ${blob.path}` };
  }
  files.set(blob.path, read.bytes);
  return { ok: true };
}
