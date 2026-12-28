import {
  type ConnectionChangedEvent,
  type IssueClosedEvent,
  type SourceIssue,
} from "../../../../src/plugins/api";
import type { LinearAdministration, LinearIssueClosed } from "./administration";

export const LINEAR_PROVIDER = "linear";
const LINEAR_NAME = "Linear";

export function linearSourceIssue(issue: {
  issueId: string;
  identifier: string | null;
  organizationId: string | null;
}): SourceIssue {
  return {
    source: LINEAR_PROVIDER,
    sourceName: LINEAR_NAME,
    externalId: issue.issueId,
    key: issue.identifier,
    organizationId: issue.organizationId,
  };
}

export function linearIssueClosedEvent(closed: LinearIssueClosed): IssueClosedEvent {
  return {
    kind: "issue_closed",
    issue: linearSourceIssue(closed),
    outcome: closed.stateType === "completed" ? "completed" : "cancelled",
    closedAtMs: closed.closedAtMs,
  };
}

export function linearConnectionChangedEvent(
  administration: LinearAdministration,
): ConnectionChangedEvent {
  return {
    kind: "connection_changed",
    source: LINEAR_PROVIDER,
    change:
      administration.kind === "revoked"
        ? "revoked"
        : administration.kind === "teams"
          ? "access_changed"
          : "notification",
  };
}
