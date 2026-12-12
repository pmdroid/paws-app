import type { EpicSnapshot, LinearSubIssue } from "../linear";
import type { DelegationScope } from "../db";

const FINISHED_ISSUE_STATES = ["completed", "canceled"];

export function openSubIssue(issue: Pick<LinearSubIssue, "stateType">): boolean {
  return !FINISHED_ISSUE_STATES.includes(issue.stateType ?? "");
}

export function delegatedSubIssues(
  snapshot: EpicSnapshot,
  scope: DelegationScope | null,
  kept: ReadonlySet<string> = new Set(),
): LinearSubIssue[] {
  if (scope === "issue") return [];
  return snapshot.subIssues.filter((issue) => openSubIssue(issue) || kept.has(issue.linearIssueId));
}
