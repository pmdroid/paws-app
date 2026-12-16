import { PolicyReadUnavailable, type PolicyReadError } from "./policy/git";
import { journalCaught } from "../journal";
import { parseRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";
import { decodeUtf8 } from "./policy/document";
/**
 * In-process Closeout draft 0.1 operations.
 *
 * `validate`, `decision`, `run`, and `addReview` read the policy from
 * `origin/main` through {@link loadPolicy}.
 * `digest` hashes the policy files in the repository directory. The
 * conformance digest fixture appends a newline to a referenced file and
 * requires that hash to change without another commit.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { attemptsLeft, evaluate, ruleRequirement, type EvaluateRequest } from "./evaluate/evaluate";
import { PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION, type EvaluateTrust } from "./evaluate/trust";
import { createEvidenceStore } from "./evidence/store";
import { evidenceAttemptKey } from "./retry";
import { approvalsAtHead, publishedAtHead } from "./published";
import {
  loadCommitPolicy,
  confirmedOriginMain,
  filled,
  loadFileAt,
  ROOT_FILE_MAX_BYTES,
  loadRootFilesAt,
  loadPolicy,
  loadPolicyFiles,
  loadTreePolicy,
  treeFiles,
  type PolicyFilesLoad,
  type RootFilesLoad,
} from "./policy/load";
import type { GitBlob, GitReader } from "./policy/git";
import { recheckDigest } from "./policy/canonical";
import { anyPathMatches } from "./policy/paths";
import { PUBLIC_POLICY_PATH } from "./policy/resolve";
import { changesPolicyInput } from "./policy/inputs";
import { isPreExisting, type ChangedLines } from "./review/changed";
import type { CloseoutRoute } from "./evaluate/route";
import { earlierFindings } from "./review/earlier";
import { scrubCommandEnv, type PullRequestDraft } from "./run/env";
import {
  changedLineRanges,
  changedLines,
  changedPaths as diffPaths,
  highRiskGlobsAt,
  DIFF_OUTPUT_BYTES,
  git,
  resolveCommit,
  spawnArgv,
} from "./run/exec";
import { withRetryLock } from "./run/lock";
import { RULECHECK_CHECK_ID, rulecheckTreeDigest } from "./run/rulecheck";
import type { CloseoutProgress } from "./run/progress";
import {
  reusableProbeChecks,
  runCloseoutCommands,
  type CloseoutCommandPort,
  type CloseoutRunInput,
} from "./run/run";
import { withSince, type SinceRun } from "./since";
import { planTestSelection } from "./tests";
import {
  SPEC_VERSION,
  type CandidateIdentity,
  type CiSource,
  type TurnPass,
  type CarriedPass,
  type DecisionDocument,
  type DecisionWarning,
  type EarlierFinding,
  type EvidenceRecord,
  type Finding,
  type Gate,
  type Independence,
  type EvidenceApproval,
  type PublishedEvidence,
  type ResolvedPolicy,
  type ResolvedCommand,
  type ResolvedEvidence,
  type ResolvedPolicyAbsent,
  type ResolvedRequirement,
  type ResolvedReview,
  type ResolvedRule,
  type RerunPolicy,
  type RetryPolicy,
  type ReviewRecord,
  type ReviewResult,
  type Reviewer,
  type Severity,
  type TestResources,
  type TestSelect,
} from "./types";

export const FETCH_TIMEOUT_MS = 120_000;
const REMOTE_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 30_000;

const ABSENT: ResolvedPolicyAbsent = {
  source: "none",
  digest: null,
  entryPath: null,
  setup: [],
  items: [],
  files: [],
};

export type ValidateResult =
  | {
      ok: true;
      specVersion: typeof SPEC_VERSION;
      absent: boolean;
      path: string | null;
      digest: string | null;
      items: string[];
      warnings: DecisionWarning[];
    }
  | { ok: false; message: string };

export type DecisionInput = {
  checkoutExclusions?: readonly string[];
  repo: string;
  base: string;
  head: string;
  gate: Gate;
  task?: string;
  candidate?: CandidateIdentity;
  /** Defaults to `<repo>/.closeout`. */
  evidenceDir?: string;
  retryBaseline?: readonly string[];
  trust?: EvaluateTrust;
  env?: NodeJS.ProcessEnv;
  /** The task's videos and screenshots, for `evidence` requirements. */
  published?: readonly PublishedEvidence[];
  /** Visual reviews of those files, for `approval: human` requirements. */
  approvals?: readonly EvidenceApproval[];
  policyCommit?: string;
  route?: CloseoutRoute;
};

export type RunRequest = {
  signal?: AbortSignal;
  checkoutExclusions?: readonly string[];
  repo: string;
  base: string;
  head: string;
  gate: Gate;
  task?: string;
  candidate: CandidateIdentity;
  evidenceDir?: string;
  /** `~/.paws` override for the detached worktree. */
  pawsHome?: string;
  retryBaseline?: readonly string[];
  trust?: EvaluateTrust;
  env?: NodeJS.ProcessEnv;
  progress?: CloseoutProgress;
  commandRunner?: CloseoutCommandPort;
  published?: readonly PublishedEvidence[];
  approvals?: readonly EvidenceApproval[];
  /** Command checks whose result comes from green CI at `head`. See {@link ciMappings}. */
  fromCi?: readonly CiSource[];
  fromTurn?: readonly TurnPass[];
  onReuseRejected?: CloseoutRunInput["onReuseRejected"];
  onTurnReused?: CloseoutRunInput["onTurnReused"];
  carried?: readonly CarriedPass[];
  since?: SinceRun;
  pullRequest?: PullRequestDraft;
  policyCommit?: string;
  route?: CloseoutRoute;
  only?: readonly string[];
  deferredDetail?: string;
};

export type ReviewIntake = Reviewer;

export type AddReviewInput = {
  checkoutExclusions?: readonly string[];
  repo: string;
  base: string;
  head: string;
  gate: Gate;
  task?: string;
  /** Qualified id of the review requirement. */
  itemId: string;
  candidate: CandidateIdentity;
  reviewer: ReviewIntake;
  evidenceDir?: string;
  retryBaseline?: readonly string[];
  trust?: EvaluateTrust;
  env?: NodeJS.ProcessEnv;
  policyCommit?: string;
};

export type AddReviewResult = { ok: true; record: ReviewRecord } | { ok: false; message: string };

export function createGitReader(
  options: { env?: NodeJS.ProcessEnv; fetchTimeoutMs?: number; remoteTimeoutMs?: number } = {},
): GitReader {
  const reader: GitReader = {
    async fetchOriginMain(repo) {
      const fetched = await gitNetwork(
        repo,
        ["fetch", "--no-tags", "origin", `+refs/heads/main:${CLOSEOUT_ORIGIN_MAIN}`],
        options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
        options.env,
      );
      if (!fetched.ok) return fetched;
      const head = await git(
        repo,
        ["rev-parse", "--verify", "--end-of-options", `${CLOSEOUT_ORIGIN_MAIN}^{commit}`],
        definedEnv(process.env),
      );
      if (!head.ok) return { ok: false, stderr: head.stderr };
      const commit = head.stdout.toString("utf8").trim().toLowerCase();
      return { ok: true, commit };
    },
    async lsRemoteOriginMain(repo) {
      const listed = await gitNetwork(
        repo,
        ["ls-remote", "--exit-code", "origin", "refs/heads/main"],
        options.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS,
        options.env,
      );
      if (!listed.ok) return listed;
      return { ok: true, stdout: listed.stdout };
    },
    listBlobs: localGitReader.listBlobs,
    readBlob: localGitReader.readBlob,
  };
  return {
    ...reader,
    fetchOriginMain: (repo) => oneFetchAt(repo, () => reader.fetchOriginMain(repo)),
  };
}

const CLOSEOUT_ORIGIN_MAIN = "refs/paws/closeout/origin-main";

const fetches = new Map<string, Promise<unknown>>();

function oneFetchAt<T>(repo: string, body: () => Promise<T>): Promise<T> {
  const key = resolve(repo);
  const next = (fetches.get(key) ?? Promise.resolve()).then(body, body);
  const settled = next.catch(() => undefined);
  fetches.set(key, settled);
  void settled.then(() => fetches.get(key) === settled && fetches.delete(key));
  return next;
}

const localGitReader: Pick<GitReader, "listBlobs" | "readBlob"> = {
  async listBlobs(repo, commit, prefix) {
    const listed = await git(
      repo,
      ["-c", "core.quotepath=false", "ls-tree", "-r", "-z", commit, "--", prefix || "."],
      definedEnv(process.env),
      DIFF_OUTPUT_BYTES,
    );
    if (!listed.ok) return { ok: false, stderr: listed.stderr };
    const blobs = parseLsTree(listed.stdout, prefix === "");
    if (blobs === undefined) return { ok: false, stderr: "could not read the policy file" };
    return { ok: true, blobs };
  },
  async readBlob(repo, object) {
    const read = await git(
      repo,
      ["cat-file", "blob", object],
      definedEnv(process.env),
      DIFF_OUTPUT_BYTES,
    );
    if (!read.ok) return { ok: false, stderr: read.stderr };
    return { ok: true, bytes: new Uint8Array(read.stdout) };
  },
};

const mirrorReader = createGitReader();
let gitReader: GitReader = mirrorReader;

export function useGitReader(reader: GitReader | null): void {
  gitReader = reader ?? mirrorReader;
}

export async function hasRulecheckRules(repo: string, commit: string): Promise<boolean> {
  const path = ".rulecheck/rules";
  const listed = await filled({ repo, git: gitReader }, () =>
    gitReader.listBlobs(repo, commit, path),
  );
  return !listed.ok || listed.blobs.some((entry) => entry.path.startsWith(path + "/"));
}

export async function changedRepositoryConfigError(
  repo: string,
  base: string,
  head: string,
): Promise<string | undefined> {
  const path = REPOSITORY_CONFIG_PATH;
  const input = { repo, git: gitReader };
  const unreadable = (retryAfterMs?: number) =>
    new PolicyReadUnavailable(`could not read ${path}`, retryAfterMs, path);
  const objects = async (commit: string) => {
    const listed = await filled(input, () => gitReader.listBlobs(repo, commit, path));
    if (!listed.ok) throw unreadable(listed.retryAfterMs);
    return listed.blobs;
  };
  const compared = await gitReader.changedPaths?.(repo, base, head);
  if (compared && !compared.ok) throw unreadable(compared.retryAfterMs);
  if (compared && !compared.paths.includes(path)) return undefined;
  const atHead = await objects(head);
  if (!compared) {
    const fork = await git(repo, ["merge-base", base, head], definedEnv(process.env));
    if (!fork.ok) throw unreadable();
    if (Bun.deepEquals(await objects(fork.stdout.toString("utf8").trim()), atHead))
      return undefined;
  }
  const entry = atHead.find((blob) => blob.path === path);
  const size =
    entry?.size ??
    (entry && (await git(repo, ["cat-file", "-s", entry.object], definedEnv(process.env))).stdout);
  if (Number(size) > ROOT_FILE_MAX_BYTES)
    return `${path} is larger than ${ROOT_FILE_MAX_BYTES} bytes`;
  const read = await filled(input, () => loadFileAt(input, head, path));
  if (!read.ok && (read.kind === "unavailable" || read.message === `could not read ${path}`))
    throw unreadable(read.retryAfterMs);
  if (!read.ok) return read.message;
  if (read.bytes === null) return undefined;
  const text = decodeUtf8(read.bytes);
  if (text === undefined) return `\`${path}\` is not UTF-8 text`;
  return parseRepositoryConfig(text, "all").error;
}

export async function trustedRulecheckPass(
  repo: string,
  passes: readonly TurnPass[],
  base: string,
  head: string,
): Promise<TurnPass | undefined> {
  const candidates = passes.filter(
    (pass) =>
      pass.id === RULECHECK_CHECK_ID &&
      !pass.rejected &&
      !pass.truncated &&
      pass.head === head &&
      pass.base === base,
  );
  if (candidates.length === 0) return undefined;
  // A policy check named `rulecheck` is that check, not the built-in one.
  const input = { repo, git: gitReader };
  const loaded = await filled(input, () => loadCommitPolicy(input, base));
  if (
    !loaded.ok ||
    [...(loaded.policy?.setup ?? []), ...(loaded.policy?.items ?? [])].some(
      (item) => item.id === RULECHECK_CHECK_ID,
    )
  )
    return undefined;
  const listed = await filled({ repo, git: gitReader }, () =>
    gitReader.listBlobs(repo, base, ".rulecheck"),
  );
  const digest = listed.ok ? rulecheckTreeDigest(listed.blobs) : undefined;
  return digest === undefined ? undefined : candidates.find((pass) => pass.command === digest);
}

export async function trustedChangedPaths(
  repo: string,
  base: string,
  head: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: true; paths: string[] } | { ok: false; message: string }> {
  const read = await gitReader.changedPaths?.(repo, base, head);
  if (!read) return diffPaths(repo, base, head, scrubCommandEnv(env));
  return read.ok
    ? read
    : { ok: false, message: `changed paths are unavailable: ${read.stderr.split("\n")[0]}` };
}

export function checkoutPolicyFiles(repo: string, commit: string): Promise<PolicyFilesLoad> {
  return loadPolicyFiles({
    repo,
    git: {
      ...localGitReader,
      fetchOriginMain: async () => ({ ok: true, commit: commit }),
      lsRemoteOriginMain: async () => ({ ok: true, stdout: `${commit}\trefs/heads/main\n` }),
    },
  });
}

export async function trustedPolicyFiles(repo: string): Promise<PolicyFilesLoad> {
  return loadPolicyFiles({
    repo,
    git: gitReader,
  });
}

export async function trustedProbePassIds(
  repo: string,
  passes: readonly TurnPass[],
  base: string,
  head: string,
): Promise<string[]> {
  if (!passes.some((pass) => !pass.rejected && pass.id.startsWith("probe:") && pass.head === head))
    return [];
  const loaded = await loadOrigin(repo);
  if (!loaded.ok || loaded.policy.source === "none") return [];
  // Reserve room in the runner command for checks and rules carried by the existing paths.
  const limit = 200;
  const reserved = loaded.policy.items.length + (loaded.policy.rules?.length ?? 0);
  return reusableProbeChecks(loaded.policy, passes, base, head)
    .filter((id) => id.length <= limit)
    .slice(0, Math.max(0, limit - reserved));
}

export async function trustedOriginMain(
  repo: string,
): Promise<{ ok: true; commit: string } | { ok: false; message: string }> {
  return confirmedOriginMain({ repo, git: gitReader });
}

export async function trustedMirrorMain(
  repo: string,
): Promise<{ ok: true; commit: string } | { ok: false; message: string; absent?: true }> {
  if (gitReader.mainCommit) {
    const commit = gitReader.mainCommit(repo);
    return commit ? { ok: true, commit } : { ok: false, message: `${repo} has no main read yet` };
  }
  return diskMirrorMain(repo);
}

export async function diskMirrorMain(
  repo: string,
): Promise<{ ok: true; commit: string } | { ok: false; message: string; absent?: true }> {
  if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory())
    return { ok: false, message: `${repo} is not cloned`, absent: true };
  const head = await git(
    repo,
    ["rev-parse", "--verify", "--end-of-options", "refs/remotes/origin/main^{commit}"],
    definedEnv(process.env),
  );
  if (!head.ok) return { ok: false, message: `${repo} has no origin/main` };
  return { ok: true, commit: head.stdout.toString("utf8").trim().toLowerCase() };
}

export async function trustedKnownMain(
  repo: string,
): Promise<{ ok: true; commit: string } | { ok: false; message: string; absent?: true }> {
  if (!gitReader.mainCommit || gitReader.mainCommit(repo)) return trustedMirrorMain(repo);
  return confirmedOriginMain({ repo, git: gitReader });
}

export function trustedRootFilesAt(
  repo: string,
  commit: string,
  names: readonly string[],
): Promise<RootFilesLoad> {
  const input = { repo, git: gitReader };
  return filled(input, () => loadRootFilesAt(input, commit, names));
}

export async function trustedFirstFileAt(
  repo: string,
  commit: string,
  paths: readonly string[],
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array | null } | { ok: false; message: string }> {
  const reader = gitReader;
  const input = { repo, git: reader };
  const listed = await filled(input, () => reader.listBlobs(repo, commit, ""));
  if (!listed.ok) return { ok: false, message: "could not list files on origin/main" };
  for (const path of paths) {
    const matches = listed.blobs.filter(
      (blob) => blob.path.toLowerCase() === path.toLowerCase() && /^100(644|755)$/.test(blob.mode),
    );
    const blob = matches.find((entry) => entry.path === path) ?? matches[0];
    if (!blob) continue;
    const tooLarge = { ok: false as const, message: `${blob.path} exceeds ${maxBytes} bytes` };
    if (blob.size !== undefined && blob.size > maxBytes) return tooLarge;
    if (reader === mirrorReader) {
      const read = await git(
        repo,
        ["cat-file", "blob", blob.object],
        definedEnv(process.env),
        maxBytes,
      );
      if (read.truncated) return tooLarge;
      if (read.ok) return { ok: true, bytes: read.stdout };
      return { ok: false, message: `could not read ${blob.path} on origin/main` };
    }
    const read = await filled(input, () => reader.readBlob(repo, blob.object));
    if (!read.ok) return { ok: false, message: `could not read ${blob.path} on origin/main` };
    return read.bytes.byteLength > maxBytes ? tooLarge : read;
  }
  return { ok: true, bytes: null };
}

const UPSTREAM_MAIN = "refs/paws/upstream-main";

export async function upstreamMainFile(
  repo: string,
  path: string,
): Promise<{ ok: true; bytes: Uint8Array | null } | { ok: false; message: string }> {
  if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory())
    return { ok: false, message: `${repo} is not cloned` };
  const main = await git(
    repo,
    ["rev-parse", "--verify", "--end-of-options", `${UPSTREAM_MAIN}^{commit}`],
    definedEnv(process.env),
  );
  if (!main.ok) return { ok: false, message: `${repo} has no ${UPSTREAM_MAIN}` };
  const commit = main.stdout.toString("utf8").trim().toLowerCase();
  return loadFileAt({ repo, git: localGitReader }, commit, path);
}

export async function trustedMainFile(
  repo: string,
  path: string,
  remote?: GitReader,
): Promise<
  | { ok: true; bytes: Uint8Array | null; commit: string }
  | ({ ok: false; message: string } & PolicyReadError)
> {
  const reader = remote ?? gitReader;
  if (reader === mirrorReader && !statSync(repo, { throwIfNoEntry: false })?.isDirectory())
    return { ok: false, message: `${repo} is not cloned` };
  const input = { repo, git: reader };
  const main = await confirmedOriginMain(input);
  if (!main.ok) return main;
  const file = await filled(input, () => loadFileAt(input, main.commit, path));
  return file.ok ? { ...file, commit: main.commit } : file;
}

export function workspacePolicyFiles(root: string): PolicyFilesLoad {
  return treeFiles(root);
}

export function validateTree(root: string): ValidateResult {
  const loaded = loadTreePolicy(root);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  return presentValidate(loaded.policy, loaded.warnings);
}

/** Load `.agents/closeout.yaml` from `origin/main`. */
export async function validate(repo: string): Promise<ValidateResult> {
  const loaded = await loadOrigin(repo);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  return presentValidate(loaded.policy, loaded.warnings);
}

export type PolicySummaryCheck = {
  id: string;
  ci?: string;
  since?: string[];
  select?: TestSelect;
};

export type PolicySummary =
  | { ok: true; commit: string; rerun: RerunPolicy | null; checks: PolicySummaryCheck[] }
  | { ok: false; commit?: string; message: string };

export const NOT_FETCHED_MESSAGE = "Paws hasn't fetched this repository yet";

export async function policySummary(
  repo: string,
  pinned?: string,
  reader: Omit<GitReader, "fetchOriginMain" | "lsRemoteOriginMain"> = localGitReader,
): Promise<PolicySummary> {
  const main =
    pinned === undefined ? await diskMirrorMain(repo) : ({ ok: true, commit: pinned } as const);
  if (!main.ok) return { ok: false, message: NOT_FETCHED_MESSAGE };
  const { commit } = main;
  const loaded = await loadPolicy({
    repo,
    git: {
      ...reader,
      fetchOriginMain: async () => ({ ok: true, commit }),
      lsRemoteOriginMain: async () => ({ ok: true, stdout: `${commit}\trefs/heads/main\n` }),
    },
  });
  if (!loaded.ok) return { ok: false, commit, message: loaded.message };
  const policy = loaded.policy;
  return {
    ok: true,
    commit,
    rerun: policy.source === "none" ? null : (policy.rerun ?? null),
    checks: policy.items.flatMap((item) =>
      item.kind === "command" && !("supported" in item)
        ? [
            {
              id: item.id,
              ...(item.ci !== undefined ? { ci: item.ci } : {}),
              ...(item.since !== undefined ? { since: item.since } : {}),
              ...(item.select !== undefined ? { select: item.select } : {}),
            },
          ]
        : [],
    ),
  };
}

export async function reviewRequirements(
  repo: string,
  reader: GitReader = gitReader,
  policyCommit?: string,
): Promise<
  | {
      ok: true;
      items: Array<{
        id: string;
        gate: Gate;
        independence: Independence;
        parallel: boolean;
        failOn: Severity;
        paths?: string[];
        minChangedLines?: number;
      }>;
      reviewFirst?: { fast: string[]; later: string[] };
    }
  | { ok: false; message: string }
> {
  const loaded = await loadOrigin(repo, [], reader, policyCommit);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  const commands = loaded.policy.items.filter(
    (item): item is ResolvedCommand => item.kind === "command",
  );
  return {
    ok: true,
    ...(loaded.policy.source !== "none" && loaded.policy.review_first !== undefined
      ? {
          reviewFirst: {
            fast: commands.filter((item) => item.fast === true).map((item) => item.id),
            later: commands.filter((item) => item.fast !== true).map((item) => item.id),
          },
        }
      : {}),
    items: loaded.policy.items
      .filter((item): item is ResolvedReview => item.kind === "review")
      .map(({ id, gate, independence, parallel, failOn, paths, minChangedLines }) => ({
        id,
        gate,
        independence,
        parallel: parallel === true,
        failOn,
        ...(paths !== undefined ? { paths } : {}),
        ...(minChangedLines !== undefined ? { minChangedLines } : {}),
      })),
  };
}

/**
 * The command checks of the trusted policy that declare `ci:`, each with its CI check pattern.
 * Empty when the policy cannot be read.
 */
export async function ciMappings(repo: string): Promise<Array<{ id: string; ci: string }>> {
  const loaded = await loadOrigin(repo);
  if (!loaded.ok) return [];
  return commandCiMappings(loaded.policy);
}

function commandCiMappings(policy: ResolvedPolicy) {
  return policy.items.flatMap((item) =>
    item.kind === "command" && !("supported" in item) && item.ci !== undefined
      ? [{ id: item.id, ci: item.ci, selectsTests: item.select !== undefined }]
      : [],
  );
}

const BROAD_TEST_FILES = 120;

export async function broadTestCheck(input: {
  id: string;
  repo: string;
  base: string;
  head: string;
  covers: (ci: string) => boolean;
}): Promise<{ broad: boolean; selection: string }> {
  const none = { broad: false, selection: "none/0" };
  const loaded = await loadOrigin(input.repo);
  if (!loaded.ok) return none;
  const item = loaded.policy.items.find((entry) => entry.id === input.id);
  if (item?.kind !== "command" || "supported" in item || item.gate !== "beforePR") return none;
  if (item.ci === undefined || item.select === undefined || !input.covers(item.ci)) return none;
  const selection = await planTestSelection({
    item: { ...item, select: item.select },
    cwd: input.repo,
    base: input.base,
    head: input.head,
    env: scrubCommandEnv(),
  });
  if (!selection) return none;
  if (selection.mode === "full") return { broad: true, selection: "full/0" };
  const count = Math.max(selection.targets.length, selection.affected ?? 0);
  return { broad: count > BROAD_TEST_FILES, selection: `selected/${count}` };
}

/** Evidence requirements with `approval: human`, from the same trusted policy as Closeout. */
export async function visualReviewRequirements(
  repo: string,
): Promise<{ ok: true; items: ResolvedEvidence[] } | { ok: false; message: string }> {
  const loaded = await loadOrigin(repo);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  return {
    ok: true,
    items: loaded.policy.items.filter(
      (item): item is ResolvedEvidence =>
        item.kind === "evidence" && (item as ResolvedEvidence).approval === "human",
    ),
  };
}

/**
 * Rules with `onFail: approve`, from the same trusted policy as Closeout. Their findings wait for
 * a person instead of going back to the agent.
 */
export async function approvalRules(repo: string): Promise<ResolvedRule[]> {
  const loaded = await loadOrigin(repo);
  if (!loaded.ok || loaded.policy.source === "none") return [];
  return (loaded.policy.rules ?? []).filter((rule) => rule.onFail === "approve");
}

export async function mainFixBudget(repo: string): Promise<number | null> {
  const retry = await mainRetry(repo);
  return retry === null ? null : (retry?.fix_rounds_per_item ?? 3);
}

export const DEFAULT_NARROW_AFTER_LINES = 800;

export async function mainNarrowAfterLines(repo: string): Promise<number | null> {
  const retry = await mainRetry(repo);
  return retry === null ? null : (retry?.narrow_after_lines ?? DEFAULT_NARROW_AFTER_LINES);
}

async function mainRetry(repo: string): Promise<RetryPolicy | undefined | null> {
  const policy = await mainPolicy(repo);
  return policy === null ? null : policy?.retry;
}

export type RerunCommand = {
  id: string;
  ci?: string;
  since?: string[];
  paths?: string[];
  except?: string[];
};

export async function mainRerun(
  repo: string,
): Promise<{ digest: string; rerun?: RerunPolicy; commands: RerunCommand[] } | null> {
  const policy = await mainPolicy(repo);
  if (!policy) return null;
  return {
    digest: policy.digest,
    ...(policy.rerun ? { rerun: policy.rerun } : {}),
    commands: policy.items.flatMap((item) =>
      item.kind === "command" && !("supported" in item)
        ? [
            {
              id: item.id,
              ...(item.ci !== undefined ? { ci: item.ci } : {}),
              ...(item.since !== undefined ? { since: item.since } : {}),
              ...(item.paths !== undefined ? { paths: item.paths } : {}),
              ...(item.except !== undefined ? { except: item.except } : {}),
            },
          ]
        : [],
    ),
  };
}

const DEFAULT_TEST_RESOURCES: TestResources = { cpus: 4, memory_gb: 8 };

export async function mainTestChecks(
  repo: string,
  changed?: readonly string[],
  at?: string,
): Promise<{ id: string; resources: TestResources }[] | null> {
  const policy = at ? await commitPolicy(repo, at) : await mainPolicy(repo);
  if (policy === null) return null;
  return (policy?.items ?? []).flatMap((item) =>
    item.kind === "command" &&
    !("supported" in item) &&
    (item.select !== undefined || item.resources !== undefined || item.id === "test") &&
    item.gate === "beforePR" &&
    (changed === undefined ||
      !item.paths?.length ||
      anyPathMatches(item.paths, changed, item.except))
      ? [{ id: item.id, resources: item.resources ?? DEFAULT_TEST_RESOURCES }]
      : [],
  );
}

async function mainPolicy(
  repo: string,
): Promise<
  | { digest: string; retry?: RetryPolicy; rerun?: RerunPolicy; items: ResolvedRequirement[] }
  | undefined
  | null
> {
  const main = await trustedMirrorMain(repo);
  if (!main.ok) return null;
  return commitPolicy(repo, main.commit);
}

async function commitPolicy(repo: string, commit: string) {
  const loaded = await loadCommitPolicy({ repo, git: gitReader }, commit).catch(
    (error: unknown) => {
      journalCaught(error, "facade.commitPolicy.load", null);
      return null;
    },
  );
  if (!loaded?.ok) return null;
  return loaded.policy ?? undefined;
}

/**
 * Fix attempts the checks in `failed` still allow before the first of them is exhausted, if each
 * keeps failing: a check exhausts on the evaluation that spends its last failed attempt, so the
 * count equals the failed attempts it has left. Read from the same evidence and retry policy as
 * {@link decision}. `null` when none of them has a limit or the evidence cannot be read.
 */
export async function fixesLeft(
  input: DecisionInput,
  failed: readonly string[],
): Promise<number | null> {
  const loaded = await loadOrigin(
    input.repo,
    input.checkoutExclusions,
    gitReader,
    input.policyCommit,
  );
  if (!loaded.ok || loaded.policy.source === "none") return null;
  const policy = loaded.policy;
  const items = [
    ...policy.setup,
    ...policy.items.filter((item) => item.kind !== "evidence"),
    ...(policy.rules ?? []).map(ruleRequirement),
  ].filter((item) => failed.includes(item.id));
  if (items.length === 0) return null;
  const resolved = await resolvePair(
    input.repo,
    input.base,
    input.head,
    scrubCommandEnv(input.env),
  );
  if (!resolved.ok) return null;
  const snapshot = await createEvidenceStore({
    root: input.evidenceDir ?? join(input.repo, ".closeout"),
  }).load();
  if (snapshot.invalid !== undefined) return null;
  // Pre-existing review findings do not spend a review's attempts, as in decision().
  const lineRanges = items.some((item) => item.kind === "review")
    ? await reviewLineRanges(input, policy, snapshot.records, resolved.base, resolved.head)
    : undefined;
  const request = requestOf(input, input.candidate ?? blankCandidate(), {
    base: resolved.base,
    head: resolved.head,
    ...(lineRanges !== undefined ? { changedLineRanges: lineRanges } : {}),
  });
  let least: number | null = null;
  for (const item of items) {
    const left = attemptsLeft(
      item,
      policy.retry,
      policy.digest ?? "",
      snapshot.records,
      request,
      input.trust,
    );
    if (left !== null) least = least === null ? left : Math.min(least, left);
  }
  return least;
}

/**
 * The limit a fix-attempt line names for fix attempt `attempt`: whichever stops the item first,
 * the fix rounds or a failed check spending its attempts. `left` is {@link fixesLeft} from the
 * evaluation this fix answers, so the last fix a failing check allows is `attempt - 1 + left`.
 */
export function fixAttemptLimit(fixRounds: number, attempt: number, left: number | null): number {
  return left === null ? fixRounds : Math.min(fixRounds, attempt - 1 + left);
}

export async function retryBaseline(evidenceDir: string): Promise<string[]> {
  const snapshot = await createEvidenceStore({ root: evidenceDir }).load();
  if (snapshot.invalid) throw new Error(snapshot.invalid.message);
  return snapshot.records.map(evidenceAttemptKey);
}

/** Review records stored since `baseline` was taken, in the order they were written. */
export async function reviewRecordsSince(
  evidenceDir: string,
  baseline: readonly string[],
): Promise<ReviewRecord[]> {
  const snapshot = await createEvidenceStore({ root: evidenceDir }).load();
  if (snapshot.invalid) throw new Error(snapshot.invalid.message);
  const before = new Set(baseline);
  return snapshot.records.filter(
    (record): record is ReviewRecord =>
      record.recordType === "review" && !before.has(evidenceAttemptKey(record)),
  );
}

export async function setAsideUnreadableReviews(
  evidenceDir: string,
  reviewIds: readonly string[],
): Promise<string[]> {
  const store = createEvidenceStore({ root: evidenceDir });
  const moved: string[] = [];
  for (;;) {
    const { invalid } = await store.load();
    const itemId = invalid?.path?.split("/").at(-2);
    if (invalid?.path === undefined || itemId === undefined || !reviewIds.includes(itemId))
      return moved;
    const file = join(evidenceDir, invalid.path);
    await rename(file, `${file}.unreadable`);
    moved.push(invalid.path);
  }
}

/**
 * Findings of every review item's stored rounds in `evidenceDir`, as {@link earlierFindings}
 * lists them for that item's latest policy and task: the latest round's are `open`, an older one
 * not reported again is `fixed`. `order` places a head in history; a larger number is later.
 * Empty when the evidence cannot be read.
 */
export async function reviewRoundFindings(
  evidenceDir: string,
  order: (head: string) => number,
): Promise<Array<EarlierFinding & { itemId: string }>> {
  const snapshot = await createEvidenceStore({ root: evidenceDir }).load();
  const latest = new Map<string, ReviewRecord>();
  for (const record of snapshot.records) {
    if (record.recordType !== "review") continue;
    const seen = latest.get(record.itemId);
    if (
      seen === undefined ||
      order(record.head) - order(seen.head) > 0 ||
      (order(record.head) === order(seen.head) && record.attempt > seen.attempt)
    )
      latest.set(record.itemId, record);
  }
  return [...latest.values()].flatMap((record) =>
    earlierFindings(
      snapshot.records,
      {
        itemId: record.itemId,
        policyDigest: record.policyDigest,
        base: record.base,
        ...(record.task !== undefined ? { task: record.task } : {}),
      },
      order,
    ).map((finding) => ({ ...finding, itemId: record.itemId })),
  );
}

/**
 * The digest Closeout records for a candidate, resolved the way a Closeout run resolves its policy,
 * with the digest of the checks marked `recheck: true` under it: `""` when none is.
 * {@link PolicyUnreadable} when main was read and its policy does not load; null when the policy
 * cannot be read for another reason, such as an unreachable origin.
 */
export async function candidatePolicyDigests(
  repo: string,
  checkoutExclusions: readonly string[] = [],
): Promise<PolicyDigests | PolicyUnreadable | null> {
  const loaded = await loadOrigin(repo, checkoutExclusions);
  if (!loaded.ok) {
    if (loaded.main === undefined) return null;
    return {
      ok: false,
      message: loaded.message,
      path: PUBLIC_POLICY_PATH,
      main: loaded.main,
      commit: await lastPolicyChange(repo, loaded.main),
    };
  }
  if (loaded.policy.source === "none") return { digest: "", recheck: "", paths: [] };
  return {
    digest: loaded.policy.digest,
    recheck: recheckDigest(loaded.policy),
    paths: loaded.policy.files.map((file) => file.path),
    ci: commandCiMappings(loaded.policy),
  };
}

/** A policy's digest and the digest of its checks marked `recheck: true`. */
export type PolicyDigests = {
  digest: string;
  recheck: string;
  paths?: readonly string[];
  ci?: readonly { id: string; ci: string; selectsTests?: boolean }[];
};

export type PolicyUnreadable = PolicyReadError & {
  ok: false;
  message: string;
  path: string;
  main: string;
  commit: string | null;
};

export async function readMainPolicy(
  repo: string,
  main: string,
  reader: GitReader = mirrorReader,
): Promise<{ digest: string } | PolicyUnreadable> {
  const input = { repo, git: reader };
  const loaded = await filled(input, () => loadCommitPolicy(input, main));
  if (loaded.ok && loaded.policy) return { digest: loaded.policy.digest };
  return {
    ok: false,
    message: loaded.ok ? `no ${PUBLIC_POLICY_PATH} on main` : loaded.message,
    path: PUBLIC_POLICY_PATH,
    main,
    kind: loaded.ok ? "not_found" : (loaded.kind ?? "invalid"),
    retryAfterMs: loaded.ok ? undefined : loaded.retryAfterMs,
    commit: loaded.ok ? null : await lastPolicyChange(repo, main),
  };
}

async function lastPolicyChange(repo: string, main: string): Promise<string | null> {
  const logged = await git(
    repo,
    ["log", "-1", "--format=%H", main, "--", PUBLIC_POLICY_PATH],
    definedEnv(process.env),
  );
  if (!logged.ok) return null;
  const commit = logged.stdout.toString("utf8").trim();
  return commit.length > 0 ? commit : null;
}

/** Judge the evidence already stored for this candidate. Does not run commands. */
export async function decision(input: DecisionInput): Promise<DecisionDocument> {
  const loaded = await loadOrigin(
    input.repo,
    input.checkoutExclusions,
    gitReader,
    input.policyCommit,
  );
  const candidate = input.candidate ?? blankCandidate();
  if (!loaded.ok) {
    return evaluate(
      ABSENT,
      [],
      requestOf(input, candidate, { policyLoadError: await policyLoadError(input, loaded) }),
      input.trust,
    );
  }
  return judge(input, loaded.policy, candidate);
}

/**
 * Load the origin policy, run in-scope setup steps and commands, then evaluate.
 * Review requirements stay missing until {@link addReview}.
 */
export async function run(input: RunRequest): Promise<DecisionDocument> {
  const loaded = await loadOrigin(
    input.repo,
    input.checkoutExclusions,
    gitReader,
    input.policyCommit,
  );
  if (loaded.ok && input.since) loaded.policy = withSince(loaded.policy, input.since);
  const candidate = withTask(input.candidate, input.task);
  if (!loaded.ok) {
    return evaluate(
      ABSENT,
      [],
      requestOf(input, candidate, { policyLoadError: await policyLoadError(input, loaded) }),
      input.trust,
    );
  }
  const env = scrubCommandEnv(input.env);
  const resolved = await resolvePair(input.repo, input.base, input.head, env);
  if (!resolved.ok) {
    return evaluate(
      loaded.policy,
      [],
      requestOf(input, candidate, {
        base: resolved.base,
        head: resolved.head,
        evidenceError: resolved.message,
      }),
      input.trust,
    );
  }
  const evidenceDir = input.evidenceDir ?? join(input.repo, ".closeout");
  const evidence = createEvidenceStore({ root: evidenceDir });
  const rejections = new Map<string, string>();
  const ran = await runCloseoutCommands({
    signal: input.signal,
    onReuseRejected(check, reason, detail) {
      rejections.set(check, detail);
      input.onReuseRejected?.(check, reason, detail);
    },
    ...(input.onTurnReused ? { onTurnReused: input.onTurnReused } : {}),
    changedLineRanges: await reviewLineRanges(
      input,
      loaded.policy,
      (await evidence.load()).records,
      resolved.base,
      resolved.head,
    ),
    checkoutExclusions: input.checkoutExclusions,
    repo: input.repo,
    policy: loaded.policy,
    base: resolved.base,
    head: resolved.head,
    resolved: { base: resolved.base, head: resolved.head },
    candidate,
    evidence,
    evidenceDir,
    gate: input.gate,
    ...(input.pawsHome !== undefined ? { home: input.pawsHome } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
    ...(input.commandRunner ? { commandRunner: input.commandRunner } : {}),
    ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
    ...(input.fromCi !== undefined ? { fromCi: input.fromCi } : {}),
    ...(input.fromTurn !== undefined ? { fromTurn: input.fromTurn } : {}),
    ...(input.carried !== undefined ? { carried: input.carried } : {}),
    ...(input.pullRequest !== undefined ? { pullRequest: input.pullRequest } : {}),
    ...(input.only !== undefined ? { only: input.only } : {}),
    ...(input.deferredDetail !== undefined ? { deferredDetail: input.deferredDetail } : {}),
  });
  if (ran.blocked !== undefined) {
    return evaluate(
      loaded.policy,
      [],
      requestOf(input, candidate, {
        base: resolved.base,
        head: resolved.head,
        evidenceError: ran.blocked,
      }),
      input.trust,
    );
  }
  const { base, head } = resolved;
  const result = await finish(input, loaded.policy, candidate, base, head, evidenceDir);
  for (const item of result.items) {
    const detail = rejections.get(item.id);
    if (detail && item.state !== "skipped") item.message += ` ${detail}`;
  }
  return result;
}

/**
 * Findings whose `path:line` was not added or changed in `base..head`.
 * Empty when the diff cannot be read, so every finding still counts.
 */
export async function preExistingFindings<T extends Finding>(
  repo: string,
  base: string,
  head: string,
  findings: readonly T[],
  env?: NodeJS.ProcessEnv,
): Promise<T[]> {
  if (findings.length === 0) return [];
  const changed = await changedLineRanges(repo, base, head, scrubCommandEnv(env));
  return findings.filter((finding) => isPreExisting(finding, changed));
}

/** Run the reviewer and store the next review record. Does not decide acceptance. */
export async function addReview(input: AddReviewInput): Promise<AddReviewResult> {
  const loaded = await loadOrigin(
    input.repo,
    input.checkoutExclusions,
    gitReader,
    input.policyCommit,
  );
  if (!loaded.ok) return { ok: false, message: loaded.message };
  if (loaded.policy.source === "none" || loaded.policy.digest === null) {
    return { ok: false, message: "no closeout policy" };
  }
  const policy = loaded.policy;
  const item = policy.items.find((entry) => isReview(entry, input.itemId, input.gate));
  if (item === undefined) {
    return { ok: false, message: `no review requirement ${input.itemId} at ${input.gate}` };
  }
  const candidate = withTask(input.candidate, input.task);
  const env = scrubCommandEnv(input.env);
  const resolved = await resolvePair(input.repo, input.base, input.head, env);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  const evidenceDir = input.evidenceDir ?? join(input.repo, ".closeout");
  const preflight = await finish(
    input,
    policy,
    candidate,
    resolved.base,
    resolved.head,
    evidenceDir,
  );
  const blocked = preflight.items.find((entry) => entry.id === input.itemId);
  if (blocked?.state === "exhausted" || blocked?.state === "invalid" || preflight.message) {
    return { ok: false, message: blocked?.message ?? preflight.message ?? "review is blocked" };
  }
  const earlier = await earlierRounds(
    input.repo,
    evidenceDir,
    {
      itemId: item.id,
      policyDigest: policy.digest,
      base: resolved.base,
      ...(candidate.task !== undefined ? { task: candidate.task } : {}),
    },
    env,
  );
  const reviewed = await input.reviewer.review({
    checkoutExclusions: input.checkoutExclusions,
    item,
    candidate,
    base: resolved.base,
    head: resolved.head,
    policyDigest: policy.digest,
    skillFiles: policy.skillFiles,
    worktree: input.repo,
    ...(earlier.length > 0 ? { earlier } : {}),
  });
  return withRetryLock(evidenceDir, policy.retry !== undefined, async () => {
    const current = await finish(
      input,
      policy,
      candidate,
      resolved.base,
      resolved.head,
      evidenceDir,
    );
    const row = current.items.find((entry) => entry.id === input.itemId);
    if (row?.state === "exhausted" || row?.state === "invalid" || current.message) {
      return { ok: false, message: row?.message ?? current.message ?? "review is blocked" };
    }
    const evidence = createEvidenceStore({ root: evidenceDir });
    const attempt = await evidence.nextAttempt({
      policyDigest: policy.digest,
      head: resolved.head,
      itemId: input.itemId,
    });
    const record = toReviewRecord(
      input,
      item.id,
      resolved.base,
      resolved.head,
      policy.digest,
      attempt,
      reviewed,
    );
    try {
      await evidence.add(record);
    } catch (error) {
      journalCaught(error, "facade.addReview.add", input.itemId);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, message };
    }
    const stored = await evidence.load();
    const written = stored.records.find(
      (entry) =>
        entry.recordType === "review" &&
        entry.itemId === record.itemId &&
        entry.attempt === attempt &&
        entry.head === record.head,
    );
    if (written === undefined || written.recordType !== "review") {
      return {
        ok: false,
        message: stored.invalid?.message ?? "could not read the evidence directory",
      };
    }
    return { ok: true, record: written };
  });
}

/** Earlier review rounds of this item, ordered by how far each head is from base. */
async function earlierRounds(
  repo: string,
  evidenceDir: string,
  scope: { itemId: string; policyDigest: string; base: string; task?: string },
  env: Record<string, string>,
): Promise<EarlierFinding[]> {
  const snapshot = await createEvidenceStore({ root: evidenceDir }).load();
  const heads = new Set(
    snapshot.records
      .filter((record) => record.recordType === "review" && record.itemId === scope.itemId)
      .map((record) => record.head),
  );
  if (heads.size === 0) return [];
  const distance = new Map<string, number>();
  for (const head of heads) {
    const counted = await git(repo, ["rev-list", "--count", `${scope.base}..${head}`], env);
    const value = Number(counted.stdout.toString("utf8").trim());
    distance.set(head, counted.ok && Number.isFinite(value) ? value : 0);
  }
  return earlierFindings(snapshot.records, scope, (head) => distance.get(head) ?? 0);
}

function presentValidate(policy: ResolvedPolicy, warnings: DecisionWarning[]): ValidateResult {
  return {
    ok: true,
    specVersion: SPEC_VERSION,
    absent: policy.source === "none",
    path: policy.entryPath,
    digest: policy.digest,
    items: policy.items.map((item) => item.id),
    warnings,
  };
}

async function judge(
  input: DecisionInput,
  policy: ResolvedPolicy,
  candidate: CandidateIdentity,
): Promise<DecisionDocument> {
  const env = scrubCommandEnv(input.env);
  const resolved = await resolvePair(input.repo, input.base, input.head, env);
  if (!resolved.ok) {
    return evaluate(
      policy,
      [],
      requestOf(input, candidate, {
        base: resolved.base,
        head: resolved.head,
        evidenceError: resolved.message,
      }),
      input.trust,
    );
  }
  return finish(
    input,
    policy,
    candidate,
    resolved.base,
    resolved.head,
    input.evidenceDir ?? join(input.repo, ".closeout"),
  );
}

async function finish(
  input: DecisionInput,
  policy: ResolvedPolicy,
  candidate: CandidateIdentity,
  base: string,
  head: string,
  evidenceDir: string,
): Promise<DecisionDocument> {
  const evidence = createEvidenceStore({ root: evidenceDir });
  const snapshot = await evidence.load();
  if (snapshot.invalid !== undefined) {
    return evaluate(
      policy,
      [],
      requestOf(input, candidate, { base, head, evidenceError: snapshot.invalid.message }),
      input.trust,
    );
  }
  const paths = await readChangedPaths(
    input.repo,
    policy,
    input.gate,
    base,
    head,
    input.env,
    input.route !== undefined,
  );
  if (!paths.ok) {
    return evaluate(
      policy,
      [],
      requestOf(input, candidate, { base, head, evidenceError: paths.message }),
      input.trust,
    );
  }
  const policyError = await candidatePolicyError(
    input.repo,
    policy,
    base,
    head,
    paths.paths,
    input.env,
  );
  const lines =
    input.route !== undefined ||
    policy.items.some((item) => item.gate === input.gate && "minChangedLines" in item)
      ? await changedLines(input.repo, base, head, scrubCommandEnv(input.env))
      : undefined;
  const routeGlobs = input.route
    ? await highRiskGlobsAt(input.repo, base, scrubCommandEnv(input.env))
    : undefined;
  const lineRanges = await reviewLineRanges(input, policy, snapshot.records, base, head);
  const published =
    input.published === undefined
      ? undefined
      : await publishedAtHead(
          input.repo,
          head,
          input.published,
          policy.items,
          scrubCommandEnv(input.env),
          base,
          gitReader.compare,
        );
  const approvals =
    input.approvals === undefined
      ? undefined
      : await approvalsAtHead(
          input.repo,
          head,
          input.approvals,
          policy.items,
          scrubCommandEnv(input.env),
          base,
        );
  return evaluate(
    policy,
    snapshot.records,
    requestOf(input, candidate, {
      base,
      head,
      ...(paths.paths !== undefined ? { changedPaths: paths.paths } : {}),
      ...(lines !== undefined ? { changedLines: lines } : {}),
      ...(input.route ? { route: input.route } : {}),
      ...(routeGlobs !== undefined ? { routeHighRiskGlobs: routeGlobs } : {}),
      ...(lineRanges !== undefined ? { changedLineRanges: lineRanges } : {}),
      ...(published !== undefined ? { published } : {}),
      ...(approvals !== undefined ? { approvals } : {}),
      ...(policyError !== undefined ? { candidatePolicyError: policyError } : {}),
    }),
    input.trust,
  );
}

async function candidatePolicyError(
  repo: string,
  policy: ResolvedPolicy,
  base: string,
  head: string,
  changed: readonly string[] | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string | undefined> {
  const diff = changed
    ? { ok: true as const, paths: changed }
    : await trustedChangedPaths(repo, base, head, env);
  if (diff.ok && !changesPolicyInput(policy, diff.paths)) return undefined;
  const reader = { repo, git: gitReader };
  const candidate = await filled(reader, () => loadCommitPolicy(reader, head));
  return candidate.ok ? undefined : candidate.message;
}

export async function mergeResultPolicyError(
  repo: string,
  base: string,
  head: string,
): Promise<string | undefined> {
  const main = await loadCommitPolicy({ repo, git: gitReader }, base);
  const diff = await git(
    repo,
    ["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`, "--"],
    definedEnv(process.env),
    DIFF_OUTPUT_BYTES,
  );
  const paths = diff.ok ? splitNul(diff.stdout).flatMap((name) => utf8(name) ?? []) : undefined;
  if (main.ok && paths && !changesPolicyInput(main.policy ?? { files: [], items: [] }, paths))
    return undefined;
  const merged = await spawnArgv(
    ["git", "merge-tree", "--write-tree", base, head],
    repo,
    { ...definedEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
    GIT_TIMEOUT_MS / 1000,
  );
  const built = merged.started && !merged.timedOut;
  if (built && merged.exitCode === 1 && /^[0-9a-f]{40,64}\n/.test(merged.stdout)) return undefined;
  if (!built || merged.exitCode !== 0)
    throw new Error(
      `could not build the merge result of ${head.slice(0, 7)} into ${base.slice(0, 7)} (git merge-tree --write-tree needs git 2.38 or newer): ${merged.stderr.trim()}`,
    );
  const tree = merged.stdout.trim();
  const loaded = await loadCommitPolicy({ repo, git: gitReader }, tree);
  return loaded.ok ? undefined : loaded.message;
}

export const POLICY_CHANGED_ON_BOTH_SIDES =
  "policy files changed on both sides; update the branch onto main";

export async function trustedMergeResultPolicyError(
  repo: string,
  main: string,
  head: string,
): Promise<string | undefined> {
  if (!gitReader.mergeView) return mergeResultPolicyError(repo, main, head);
  const view = await gitReader.mergeView(repo, main, head);
  if (!view.ok)
    throw new Error(
      `could not read the merge result of ${head.slice(0, 7)} into ${main.slice(0, 7)}: ${view.stderr}`,
    );
  const input = { repo, git: gitReader };
  if (view.both.length) {
    const sides = [
      await filled(input, () => loadCommitPolicy(input, main)),
      await filled(input, () => loadCommitPolicy(input, head)),
    ];
    const policies = sides.map((side) =>
      side.ok && side.policy ? side.policy : { files: [], items: [] },
    );
    const touched = view.both.filter((path) =>
      policies.some((policy) => changesPolicyInput(policy, [path])),
    );
    if (touched.length) return `${POLICY_CHANGED_ON_BOTH_SIDES}: ${touched.join(", ")}`;
  }
  const loaded = await filled(input, () => loadCommitPolicy(input, view.commit));
  return loaded.ok ? undefined : loaded.message;
}

async function policyLoadError(
  input: { repo: string; head: string; env?: NodeJS.ProcessEnv },
  loaded: { source: string; message: string },
): Promise<string> {
  if (loaded.source !== "repo" || loaded.message.startsWith("origin/main is unavailable"))
    return loaded.message;
  const head = await resolveRev(input.repo, input.head, scrubCommandEnv(input.env));
  if (head === null) return loaded.message;
  const reader = { repo: input.repo, git: gitReader };
  const candidate = await filled(reader, () => loadCommitPolicy(reader, head));
  if (!candidate.ok || candidate.policy === null) return loaded.message;
  return `main's ${PUBLIC_POLICY_PATH} is invalid (${loaded.message}); this branch fixes it, and Closeout can run once it merges`;
}

/**
 * Changed lines for this candidate and for every earlier review record of a
 * review at this gate, keyed by `base..head`. A range git cannot read is left
 * out, so that record's findings all count.
 */
async function reviewLineRanges(
  input: DecisionInput,
  policy: ResolvedPolicy,
  records: readonly EvidenceRecord[],
  base: string,
  head: string,
): Promise<Map<string, ChangedLines> | undefined> {
  const reviews = new Set(
    policy.items
      .filter((item) => item.gate === input.gate && item.kind === "review")
      .map((item) => item.id),
  );
  if (reviews.size === 0) return undefined;
  const ranges = new Map<string, [string, string]>([[`${base}..${head}`, [base, head]]]);
  for (const record of records) {
    if (record.recordType !== "review" || !reviews.has(record.itemId)) continue;
    ranges.set(`${record.base}..${record.head}`, [record.base, record.head]);
  }
  const env = scrubCommandEnv(input.env);
  const read = new Map<string, ChangedLines>();
  for (const [key, [from, to]] of ranges) {
    const changed = await changedLineRanges(input.repo, from, to, env);
    if (changed !== undefined) read.set(key, changed);
  }
  return read;
}

function requestOf(
  input: {
    base: string;
    head: string;
    gate: Gate;
    task?: string;
    retryBaseline?: readonly string[];
  },
  candidate: CandidateIdentity,
  extra: Partial<EvaluateRequest> & { base?: string; head?: string },
): EvaluateRequest {
  const request: EvaluateRequest = {
    base: extra.base ?? input.base,
    head: extra.head ?? input.head,
    gate: input.gate,
    candidate,
  };
  if (input.task !== undefined) request.task = input.task;
  if (input.retryBaseline !== undefined) request.retryBaseline = input.retryBaseline;
  if (extra.changedPaths !== undefined) request.changedPaths = extra.changedPaths;
  if (extra.changedLines !== undefined) request.changedLines = extra.changedLines;
  if (extra.changedLineRanges !== undefined) request.changedLineRanges = extra.changedLineRanges;
  if (extra.evidenceError !== undefined) request.evidenceError = extra.evidenceError;
  if (extra.policyLoadError !== undefined) request.policyLoadError = extra.policyLoadError;
  if (extra.candidatePolicyError !== undefined)
    request.candidatePolicyError = extra.candidatePolicyError;
  if (extra.published !== undefined) request.published = extra.published;
  if (extra.approvals !== undefined) request.approvals = extra.approvals;
  if (extra.route !== undefined) request.route = extra.route;
  if (extra.routeHighRiskGlobs !== undefined) request.routeHighRiskGlobs = extra.routeHighRiskGlobs;
  return request;
}

async function readChangedPaths(
  repo: string,
  policy: ResolvedPolicy,
  gate: Gate,
  base: string,
  head: string,
  env: NodeJS.ProcessEnv | undefined,
  routed = false,
): Promise<{ ok: true; paths?: string[] } | { ok: false; message: string }> {
  if (!needsPaths(policy, gate) && !routed) return { ok: true };
  const diff = await trustedChangedPaths(repo, base, head, env);
  if (!diff.ok) return routed && !needsPaths(policy, gate) ? { ok: true } : diff;
  return { ok: true, paths: diff.paths };
}

function needsPaths(policy: ResolvedPolicy, gate: Gate): boolean {
  const has = (paths: string[] | undefined) => paths !== undefined && paths.length > 0;
  return (
    policy.setup.some((step) => step.gate === gate && has(step.paths)) ||
    policy.items.some((item) => item.gate === gate && has(item.paths)) ||
    (gate === "beforePR" &&
      policy.source !== "none" &&
      (policy.rules ?? []).some((rule) => has(rule.paths)))
  );
}

export const COMMIT_LOOKUP_UNREACHABLE = "GitHub could not be reached; retry Closeout.";

type RevLookup =
  | { sha: string }
  | { sha: null; local: string; github: string; repository?: string };

async function lookupRev(
  repo: string,
  rev: string,
  env: Record<string, string>,
): Promise<RevLookup> {
  const local = await resolveCommit(repo, rev, env);
  if (local !== null) return { sha: local };
  const remote = await gitReader.resolveCommit?.(repo, rev);
  if (remote?.sha) return { sha: remote.sha };
  const missed = remote?.sha === null ? remote : undefined;
  return {
    sha: null,
    local: existsSync(repo) ? "not found" : "no mirror",
    github: missed ? missed.outcome : "not used",
    ...(missed?.repository ? { repository: missed.repository } : {}),
  };
}

async function resolveRev(
  repo: string,
  rev: string,
  env: Record<string, string>,
): Promise<string | null> {
  return (await lookupRev(repo, rev, env)).sha;
}

function unresolvedMessage(
  misses: { side: "base" | "head"; rev: string; lookup: Exclude<RevLookup, { sha: string }> }[],
): string {
  const sides = misses.map(({ side }) => side).join(" and ");
  const commits = misses.map(({ rev }) => `${rev.slice(0, 12)}…`).join(" and ");
  const repository =
    misses.find(({ lookup }) => lookup.repository)?.lookup.repository ?? "the repository";
  const looked = misses
    .map(
      ({ side, lookup }) =>
        `${misses.length > 1 ? `${side}: ` : ""}local git (${lookup.local}), GitHub (${lookup.github})`,
    )
    .join("; ");
  const outcomes = misses.map(({ lookup }) => lookup.github);
  const cause = outcomes.some((outcome) => outcome.startsWith("error"))
    ? COMMIT_LOOKUP_UNREACHABLE
    : outcomes.includes("not found")
      ? "The agent's commit may not be pushed, or the branch was force-pushed."
      : "Paws has no GitHub access for this repository.";
  return [
    `Closeout could not find the ${sides} commit ${commits} in ${repository}.`,
    `Paws looked in: ${looked}.`,
    cause,
  ].join("\n");
}

async function resolvePair(
  repo: string,
  baseRev: string,
  headRev: string,
  env: Record<string, string>,
): Promise<
  | { ok: true; base: string; head: string }
  | { ok: false; base: string; head: string; message: string }
> {
  const base = await lookupRev(repo, baseRev, env);
  const head = await lookupRev(repo, headRev, env);
  if (base.sha === null || head.sha === null) {
    const misses = [
      ...(base.sha === null ? [{ side: "base" as const, rev: baseRev, lookup: base }] : []),
      ...(head.sha === null ? [{ side: "head" as const, rev: headRev, lookup: head }] : []),
    ];
    return {
      ok: false,
      base: base.sha ?? "",
      head: head.sha ?? "",
      message: unresolvedMessage(misses),
    };
  }
  return { ok: true, base: base.sha, head: head.sha };
}

async function loadOrigin(
  repo: string,
  checkoutExclusions: readonly string[] = [],
  reader = gitReader,
  commit?: string,
): ReturnType<typeof loadPolicy> {
  const loaded = await loadPolicy({
    repo,
    git:
      commit === undefined
        ? reader
        : {
            ...reader,
            fetchOriginMain: async () => ({ ok: true, commit }),
            lsRemoteOriginMain: async () => ({ ok: true, stdout: `${commit}\trefs/heads/main\n` }),
          },
  });
  if (!loaded.ok && loaded.kind === "unavailable")
    throw new PolicyReadUnavailable(loaded.message, loaded.retryAfterMs);
  if (loaded.ok && loaded.policy.source !== "none" && checkoutExclusions.length) {
    loaded.policy = {
      ...loaded.policy,
      digest: `sha256:${createHash("sha256")
        .update(
          JSON.stringify({
            policy: loaded.policy.digest,
            checkoutExclusions: [...new Set(checkoutExclusions)].sort(),
          }),
        )
        .digest("hex")}`,
    };
  }
  return loaded;
}

function toReviewRecord(
  input: AddReviewInput,
  itemId: string,
  base: string,
  head: string,
  policyDigest: string,
  attempt: number,
  reviewed: ReviewResult,
): ReviewRecord {
  const task = input.task ?? input.candidate.task;
  return {
    specVersion: SPEC_VERSION,
    recordType: "review",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId,
    base,
    head,
    policyDigest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_NAME, version: PAWS_CLOSEOUT_VERSION },
    producer: reviewed.producer,
    findings: reviewed.findings,
    artifacts: reviewed.artifacts,
  };
}

function isReview(
  item: ResolvedPolicy["items"][number],
  id: string,
  gate: Gate,
): item is ResolvedReview {
  return item.id === id && item.gate === gate && item.kind === "review" && !("supported" in item);
}

function withTask(candidate: CandidateIdentity, task: string | undefined): CandidateIdentity {
  if (task === undefined) return candidate;
  return { ...candidate, task };
}

function blankCandidate(): CandidateIdentity {
  return { session: "", model: "", provider: "" };
}

async function gitNetwork(
  repo: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  const spawned = await spawnArgv(
    ["git", ...args],
    repo,
    { ...definedEnv(env), GIT_TERMINAL_PROMPT: "0" },
    timeoutMs / 1000,
  );
  if (spawned.timedOut) return { ok: false, stderr: "spawn git ETIMEDOUT" };
  if (!spawned.started || spawned.exitCode !== 0) return { ok: false, stderr: spawned.stderr };
  return { ok: true, stdout: spawned.stdout };
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function parseLsTree(bytes: Buffer, wholeTree = false): GitBlob[] | undefined {
  const blobs: GitBlob[] = [];
  for (const record of splitNul(bytes)) {
    const tab = record.indexOf(0x09);
    if (tab < 0) return undefined;
    const meta = utf8(record.subarray(0, tab));
    const path = utf8(record.subarray(tab + 1));
    if (wholeTree && path === undefined) continue;
    if (meta === undefined || path === undefined || path.length === 0) return undefined;
    const [mode, kind, object] = meta.split(" ");
    if (wholeTree && kind === "commit") continue;
    if (kind !== "blob" || mode === undefined || object === undefined || !isBlobSha(object)) {
      return undefined;
    }
    blobs.push({ mode, object: object.toLowerCase(), path });
  }
  return blobs;
}

function splitNul(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) continue;
    if (index > start) parts.push(bytes.subarray(start, index));
    start = index + 1;
  }
  if (start < bytes.length) parts.push(bytes.subarray(start));
  return parts;
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (caughtError2) {
    journalCaught(caughtError2, "facade.utf8.decode", null);
    return undefined;
  }
}

function isBlobSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}
