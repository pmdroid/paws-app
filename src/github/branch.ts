import { isIssueKey, pullRequestBody } from "../core";

export function branchForIssue(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}

export function squashCommitMessage(
  issue: string,
  text: string,
  closes: boolean | string = true,
): string {
  return pullRequestBody(issue, text, closes);
}

export function githubHttpsUrl(owner: string, repo: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error("owner and repo must be url-safe names");
  }
  return `https://github.com/${owner}/${repo}.git`;
}
