import { branchForIssue } from "../core";

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}
