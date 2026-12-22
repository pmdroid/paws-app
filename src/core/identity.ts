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

/** The provider name of an issue that came from Linear. */
export const LINEAR_PROVIDER = "linear";
