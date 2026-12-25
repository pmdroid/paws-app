export type LinearSchedulingMetadata = {
  teamId?: string;
  projectId?: string | null;
  projectLeadId?: string | null;
  projectName?: string | null;
  assigneeId?: string | null;
  priority?: number;
  labels?: string[];
};

export type LinearSubIssue = LinearSchedulingMetadata & {
  linearIssueId: string;
  identifier: string;
  title: string;
  description?: string | null;
  acceptanceCriteria?: string | null;
  stateType?: string | null;
  url?: string | null;
};

export type EpicSnapshot = LinearSchedulingMetadata & {
  linearIssueId: string;
  identifier: string;
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  stateType?: string | null;
  subIssues: readonly LinearSubIssue[];
};

export type DependencyEdge = {
  blockerLinearIssueId: string;
  blockedLinearIssueId: string;
  blockerStateType?: string;
  blockerLabels?: readonly string[];
};

export type IntakeDecision =
  | { outcome: "accepted" }
  | {
      outcome: "refused" | "retry";
      reason: string;
      quiet?: boolean;
      response?: boolean;
    };
