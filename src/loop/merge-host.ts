import { boundGitHubHost } from "../code-host";
import type { RepositoryBinding } from "../core";
import type { GitExec } from "../git";
import {
  acquireOperationToken,
  adoptRunnerRebase,
  branchForIssue,
  classifyCiFailure,
  failedRunJobs,
  mergeCheckoutDirty,
  readMergeHeads,
  readSharedFiles,
  rebaseOntoMain,
  rerunFailedCi,
  squashCommitMessage,
  type GitHubBinding,
} from "../github";
import type { MergePublication, MergePull } from "../merge";
import type { CodeHost } from "../plugins";

export type MergeCheckout = {
  worktree: string;
  ref?: string;
  storedCandidate?: true;
  issue: string;
  branchKey: string;
  branch?: string;
  summary: string;
  closes: boolean | string;
  commit: { title: string; message?: string; env?: Record<string, string> };
  /* Why: Without mirrors, Paws compares the changed files on GitHub. */
  fromGitHub: boolean;
};

function credentials({ tokenProvider, appId, installationId, privateKeyPem }: GitHubBinding) {
  return { ...(tokenProvider ? { tokenProvider } : {}), appId, installationId, privateKeyPem };
}

export function boundRepositoryHost(
  { remoteUrl }: RepositoryBinding,
  github: GitHubBinding,
  sleep?: (ms: number) => Promise<void>,
): CodeHost {
  const access: Parameters<typeof boundGitHubHost>[1] = {
    gitAccess: async () => ({ state: "ready", value: { url: remoteUrl, signIn: null } }),
    bot: async () => ({ state: "refused", message: "This Paws has no bot account." }),
  };
  return boundGitHubHost(github, access, sleep ? { sleep } : {});
}

export function mergePull(
  pull: Omit<MergePull, "host" | "change" | "authorize">,
  github: GitHubBinding,
  host: CodeHost = boundRepositoryHost(pull.repository, github),
): MergePull {
  const { owner, repo } = pull.repository;
  const { client } = github;
  return {
    ...pull,
    host,
    change: { repository: `${owner}/${repo}`, number: pull.pull.number },
    authorize: async () => {
      await acquireOperationToken({ client, owner, repo, ...credentials(github) }, "merge");
    },
  };
}

/* Why: The Git work and CI runs of a merge, which Paws still does through GitHub itself. */
export function mergePublication(
  pull: MergePull,
  github: GitHubBinding & { gitExec?: GitExec },
  checkout: MergeCheckout,
): MergePublication {
  const { worktree, summary, commit, issue, branchKey, fromGitHub } = checkout;
  const { owner, repo, remoteUrl } = pull.repository;
  const { client, gitExec } = github;
  const branch = checkout.branch ?? branchForIssue(branchKey);
  const signIn = { client, owner, repo, ...credentials(github) };
  const input = {
    ...signIn,
    worktree,
    ...(checkout.ref ? { ref: checkout.ref } : {}),
    ...(checkout.storedCandidate ? { storedCandidate: true } : {}),
    issue,
    branch,
    prNumber: pull.pull.number,
    ...(commit.env ? { commitEnv: commit.env } : {}),
    remoteUrl,
    ...(gitExec ? { gitExec } : {}),
  };
  const request = { ...signIn, signal: pull.signal };
  return {
    ...pull,
    worktree,
    branch,
    summary,
    commit: {
      title: commit.title,
      message: squashCommitMessage(issue, commit.message ?? summary, checkout.closes),
    },
    git: (run) => {
      const lane = { ...input, ...run };
      return {
        dirty: () => mergeCheckoutDirty(lane),
        heads: () => readMergeHeads(lane),
        shared: (heads, packages) => readSharedFiles({ ...lane, fromGitHub }, heads, packages),
        rebase: (from) =>
          rebaseOntoMain(from === undefined ? lane : { ...lane, expectedHead: from }),
        adopt: (heads, signal) => adoptRunnerRebase(lane, heads, signal),
      };
    },
    rerunCi: (head, runs, claims) =>
      rerunFailedCi({
        ...request,
        ...claims,
        ...(runs === "cancelled"
          ? { prNumber: pull.pull.number }
          : { candidate: { head, runs: [...runs] } }),
      }),
    infrastructureFailure: async (head, runs) =>
      classifyCiFailure(await failedRunJobs(request, head, runs)) === "infrastructure",
  };
}
