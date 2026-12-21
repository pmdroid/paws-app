import {
  LINEAR_PROVIDER,
  type ConnectionChangedEvent,
  type IssueClosedEvent,
  type SourceIssue,
} from "../core";
import type { LinearAdministration, LinearIssueClosed } from "./administration";

const LINEAR_NAME = "Linear";

/** A Linear issue as the issue a source event names. */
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

/** A Linear issue moved to a completed or canceled state, as the core issue closed event. */
export function linearIssueClosedEvent(closed: LinearIssueClosed): IssueClosedEvent {
  return {
    kind: "issue_closed",
    issue: linearSourceIssue(closed),
    outcome: closed.stateType === "completed" ? "completed" : "cancelled",
    closedAtMs: closed.closedAtMs,
  };
}

/** A Linear app revocation, permission change or app notification, as the core event. */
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
