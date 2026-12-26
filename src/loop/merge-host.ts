import { branchForIssue, squashCommitMessage } from "../core";
import type { MergePublication, MergePull } from "../merge";
import type { CodeHost } from "../plugins";
import type { MergeCheckout, RepositoryHost } from "./repository-host";

export type PublishedCheckout = Omit<MergeCheckout, "branch" | "commitEnv"> & {
  branchKey: string;
  branch?: string;
  summary: string;
  closes: boolean | string;
  commit: { title: string; message?: string; env?: Record<string, string> };
};

export function mergePull(
  pull: Omit<MergePull, "host" | "change" | "authorize">,
  repositoryHost: Pick<RepositoryHost, "host" | "authorizeMerge">,
  host: CodeHost = repositoryHost.host,
): MergePull {
  const { owner, repo } = pull.repository;
  return {
    ...pull,
    host,
    change: { repository: `${owner}/${repo}`, number: pull.pull.number },
    authorize: () => repositoryHost.authorizeMerge(),
  };
}

/* Why: The Git work and CI runs of a merge, which the code host interface doesn't have. */
export function mergePublication(
  pull: MergePull,
  repositoryHost: Pick<RepositoryHost, "mergeGit" | "rerunFailedCi" | "failedBeforeRepositoryCode">,
  { branchKey, summary, closes, commit, ...checkout }: PublishedCheckout,
): MergePublication {
  const { worktree, issue } = checkout;
  const { number } = pull.pull;
  const { signal } = pull;
  const branch = checkout.branch ?? branchForIssue(branchKey);
  const tree = { ...checkout, branch, ...(commit.env ? { commitEnv: commit.env } : {}) };
  return {
    ...pull,
    worktree,
    branch,
    summary,
    commit: {
      title: commit.title,
      message: squashCommitMessage(issue, commit.message ?? summary, closes),
    },
    git: (run) => repositoryHost.mergeGit(tree, number, run),
    rerunCi: (head, runs, claims) =>
      repositoryHost.rerunFailedCi({
        signal,
        ...claims,
        ...(runs === "cancelled" ? { prNumber: number } : { candidate: { head, runs: [...runs] } }),
      }),
    infrastructureFailure: (head, runs) =>
      repositoryHost.failedBeforeRepositoryCode(head, runs, signal),
  };
}
