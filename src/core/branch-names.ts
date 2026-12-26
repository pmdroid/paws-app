import { pullRequestBody } from "./change-text";
import { isIssueKey } from "./identity";

export function branchForIssue(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function squashCommitMessage(
  issue: string,
  text: string,
  closes: boolean | string = true,
): string {
  return pullRequestBody(issue, text, closes);
}
