/**
 * The issue a source event names. `source` is the provider name stored on the work item's issue
 * reference, `sourceName` is how people name the source ("Linear"), and `externalId` is the
 * source's own immutable issue id. `organizationId` scopes the event to one installation of the
 * source; it is `null` when the event is already scoped to it, as a polled event is. `workspaceId`
 * names the workspace whose connected source sent the event, when one install did.
 */
export type SourceIssue = Readonly<{
  source: string;
  sourceName: string;
  externalId: string;
  key: string | null;
  organizationId: string | null;
  workspaceId?: string;
}>;

/**
 * How an issue left Paws in its source. A duplicate closes as `cancelled`. `withdrawn`: a person
 * took the issue back from Paws, and it is still open for someone else.
 */
export type IssueClosedOutcome = "completed" | "cancelled" | "withdrawn";

/**
 * The issue closed in its source, from a webhook or a catch-up read. Work started for the issue
 * before `closedAtMs` closes with it; work started later belongs to a new start and stays.
 */
export type IssueClosedEvent = Readonly<{
  kind: "issue_closed";
  issue: SourceIssue;
  outcome: IssueClosedOutcome;
  closedAtMs: number;
}>;

/**
 * What changed about a source's connection to the workspace: the app was removed (`revoked`),
 * what it may read changed (`access_changed`), or the source sent a notification about an issue.
 */
export type ConnectionChange = "revoked" | "access_changed" | "notification";

/** The source's connection to the workspace changed. */
export type ConnectionChangedEvent = Readonly<{
  kind: "connection_changed";
  source: string;
  change: ConnectionChange;
}>;

/**
 * A removed app or changed access can change what each signed-in person may see, so their access
 * is read again. A notification about one issue changes nobody's access to the workspace.
 */
export function connectionChangeResetsAccess(event: ConnectionChangedEvent): boolean {
  return event.change !== "notification";
}
