/** A provider key is one short, portable path segment and Git ref component. */
export function isIssueKey(key: string): boolean {
  return (
    typeof key === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(key) &&
    !key.includes("..") &&
    !key.endsWith(".") &&
    !key.toLowerCase().endsWith(".lock")
  );
}

/** A provider may supply one closing line, never additional paragraphs or control characters. */
export function isClosingLine(line: string): boolean {
  return (
    typeof line === "string" &&
    line.length <= 512 &&
    line.trim().length > 0 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)
  );
}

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
