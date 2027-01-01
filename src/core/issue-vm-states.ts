export const ISSUE_VM_STATES = [
  "creating",
  "awake",
  "asleep",
  "unknown",
  "deleting",
  "deleted",
  "failed",
] as const;
export type IssueVmState = (typeof ISSUE_VM_STATES)[number];
