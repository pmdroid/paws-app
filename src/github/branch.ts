import { isIssueKey, isClosingLine } from "../core";

export function branchForIssue(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}

export function fixesLine(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `Fixes ${issue}`;
}

export function pullRequestBody(
  issue: string,
  evidence: string,
  closes: boolean | string = true,
): string {
  const body = evidence.trim();
  if (closes === false) return body === "" ? "" : `${body}\n`;
  const line = closes === true ? fixesLine(issue) : closes;
  if (!isClosingLine(line)) throw new Error("Invalid issue closing line");
  return body === "" ? `${line}\n` : `${line}\n\n${body}\n`;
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
