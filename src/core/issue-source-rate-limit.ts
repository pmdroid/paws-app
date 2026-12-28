const SOURCE_LIMIT = Symbol.for("paws.issue-source-rate-limit");

export class IssueSourceRateLimit extends Error {
  readonly [SOURCE_LIMIT] = true;
  readonly retryAfterMs: number;
  constructor(delayMs: number, message = "Issue source rate limited") {
    super(message);
    this.name = "IssueSourceRateLimit";
    this.retryAfterMs = Math.max(0, delayMs);
  }
}

export function isIssueSourceRateLimit(error: unknown): error is IssueSourceRateLimit {
  return error instanceof Error && SOURCE_LIMIT in error;
}
