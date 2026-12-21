/**
 * The outside issue a work item came from. `provider` names the issue system (`"linear"` today),
 * `externalId` is that system's immutable issue id, `key` the readable key such as `PAS-123`, and
 * `url` the issue's address when Paws knows it.
 */
export type IssueRef = {
  provider: string;
  externalId: string;
  key: string;
  url?: string;
};

/**
 * Who a work item and its session are to Paws. Paws mints both ids. `issue` is absent for work that
 * has no issue behind it.
 */
export type SessionIdentity = {
  itemId: string;
  sessionId: string;
  issue?: IssueRef;
};

/** The provider name of an issue that came from Linear. */
export const LINEAR_PROVIDER = "linear";

/** The reference of a Linear issue, from the ids Linear gives. */
export function linearIssueRef(issueId: string, identifier: string, url?: string): IssueRef {
  return {
    provider: LINEAR_PROVIDER,
    externalId: issueId,
    key: identifier,
    ...(url ? { url } : {}),
  };
}
