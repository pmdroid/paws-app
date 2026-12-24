export type SourceIssue = Readonly<{
  source: string;
  sourceName: string;
  externalId: string;
  key: string | null;
  organizationId: string | null;
  workspaceId?: string;
}>;

export type IssueClosedOutcome = "completed" | "cancelled" | "withdrawn";

/* Invariant: The issue closed in its source, from a webhook or a catch-up read. Work started for the issue before `closedAtMs` closes with it; work started later belongs to a new start and stays. */
export type IssueClosedEvent = Readonly<{
  kind: "issue_closed";
  issue: SourceIssue;
  outcome: IssueClosedOutcome;
  closedAtMs: number;
}>;

export type ConnectionChange = "revoked" | "access_changed" | "notification";

export type ConnectionChangedEvent = Readonly<{
  kind: "connection_changed";
  source: string;
  change: ConnectionChange;
}>;

export function connectionChangeResetsAccess(event: ConnectionChangedEvent): boolean {
  return event.change !== "notification";
}
