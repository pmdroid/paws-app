import { branchForIssue } from "../../../../src/plugins/bundled-host";

export function ciBranchForIssue(issue: string): string {
  return `paws-ci/${branchForIssue(issue).slice("paws/".length)}`;
}
