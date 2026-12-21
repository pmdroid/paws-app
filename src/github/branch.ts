const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9._-]{0,80}$/;

/** Branch pushed for one issue: `paws/<issue>`. */
export function branchForIssue(issue: string): string {
  if (!ISSUE_KEY.test(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}

/** Linear closes the issue when the PR body contains this line. */
export function fixesLine(issue: string): string {
  if (!ISSUE_KEY.test(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `Fixes ${issue}`;
}

/**
 * The pull request body: the closing line, then the evidence. Work that has no issue to close,
 * `closes: false`, gets the evidence alone.
 */
export function pullRequestBody(issue: string, evidence: string, closes = true): string {
  const body = evidence.trim();
  if (!closes) return body === "" ? "" : `${body}\n`;
  return body === "" ? `${fixesLine(issue)}\n` : `${fixesLine(issue)}\n\n${body}\n`;
}

/** The squash commit message: the closing line when the work closes an issue, then the text. */
export function squashCommitMessage(issue: string, text: string, closes = true): string {
  return closes ? `${fixesLine(issue)}\n\n${text.trim()}\n` : `${text.trim()}\n`;
}

export function githubHttpsUrl(owner: string, repo: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error("owner and repo must be url-safe names");
  }
  return `https://github.com/${owner}/${repo}.git`;
}
