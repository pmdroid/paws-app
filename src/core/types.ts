import type { GitCommitPolicy } from "./commit-policy";
import type { DelegationState, WorkItemState } from "./states";

export type ItemId = string;
export type DelegationId = string;
export type RunId = string;

export type RunKind = "plan" | "implement" | "fix" | "rebase" | "review" | "recheck";

export type RunStatus = "provisioning" | "active" | "ended" | "lost";

export type WorkItem = {
  id: ItemId;
  delegationId: DelegationId;
  linearIssueId: string;
  linearIdentifier: string;
  title: string;
  state: WorkItemState;
  branchName: string;
  version: number;
};

export type Delegation = {
  id: DelegationId;
  linearIssueId: string;
  linearIdentifier: string;
  title: string;
  state: DelegationState;
  version: number;
};

export type Run = {
  id: RunId;
  itemId: ItemId;
  kind: RunKind;
  agent: string;
  status: RunStatus;
};

export type CheckpointPhase = "running" | "verifying" | "awaiting_input" | "merge_queue";

export type Checkpoint = {
  commitPolicy?: GitCommitPolicy;
  checkout?: { agent: string[]; checks: string[] };
  resultBody?: string;
  phase: CheckpointPhase;
  wipCommit?: string;
  turn?: number;
  baseSha?: string;
  lostCommits?: string;
  checkpointMain?: { sha: string; main: string };
  restartFrom?: { tip: string } | "main";
  hangs?: { runnerId: string; at: number }[];
  adoptedPatchIds?: string[];
  localTestHead?: string;
};
