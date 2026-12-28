export type IssueSchedulingMetadata = {
  teamId?: string;
  projectId?: string | null;
  projectLeadId?: string | null;
  projectName?: string | null;
  assigneeId?: string | null;
  priority?: number;
  labels?: string[];
};

export type SubIssue = IssueSchedulingMetadata & {
  linearIssueId: string;
  identifier: string;
  title: string;
  description?: string | null;
  acceptanceCriteria?: string | null;
  stateType?: string | null;
  url?: string | null;
};

export type EpicSnapshot = IssueSchedulingMetadata & {
  linearIssueId: string;
  identifier: string;
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  stateType?: string | null;
  subIssues: readonly SubIssue[];
};

export type DependencyEdge = {
  blockerLinearIssueId: string;
  blockedLinearIssueId: string;
  blockerStateType?: string;
  blockerLabels?: readonly string[];
};
