import { isClosingLine, isIssueKey } from "./identity";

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

export function publishedPullRequestBody(input: {
  issue: string;
  closes?: boolean | string;
  description?: string;
  evidence: string;
}): string {
  return pullRequestBody(
    input.issue,
    input.description ? `${input.description.trim()}\n\n${input.evidence}` : input.evidence,
    input.closes ?? true,
  );
}
