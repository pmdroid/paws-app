import { isIssueKey, isClosingLine } from "../core";

/** Branch pushed for one issue: `paws/<issue>`. */
export function branchForIssue(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}

/** Linear closes the issue when the PR body contains this line. */
export function fixesLine(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `Fixes ${issue}`;
}

/**
 * The pull request body: the closing line, then the evidence. Work that has no issue to close,
 * `closes: false`, gets the evidence alone.
 */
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

/** The squash commit message: the closing line when the work closes an issue, then the text. */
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
