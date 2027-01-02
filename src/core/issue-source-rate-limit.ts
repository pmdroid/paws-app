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

/* Why: Whoever calls a tracker can wrap its error, and the limit still says how long to wait. */
export function issueSourceRateLimitIn(error: unknown): IssueSourceRateLimit | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if (isIssueSourceRateLimit(current)) return current;
    current = current.cause;
  }
  return null;
}
