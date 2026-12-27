import { sharedInstance, isTransient, isTransientGitError } from "../core";
import { RepositoryUnavailableError } from "./host-answer";

export const UPSTREAM_MAIN_REF = "refs/paws/upstream-main";

export type GitHubResponse = {
  status: number;
  body: unknown;
  link?: string;
  retryAfterMs?: number;
  rateLimitResetAt?: number;
  requestId?: string;
};

/* Why: Stored failures and the journal hold these names, so they stay as they are. */
export class GitHubTokenError extends Error {
  static override [Symbol.hasInstance] = sharedInstance("GitHubTokenError");
  readonly body?: unknown;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(message: string, response?: GitHubResponse) {
    super(message);
    this.name = "GitHubTokenError";
    this.body = response?.body;
    this.status = response?.status;
    this.retryAfterMs = response?.retryAfterMs;
  }
}

export class GitHubNetworkError extends Error {
  static override [Symbol.hasInstance] = sharedInstance("GitHubNetworkError");
  override readonly name = "GitHubNetworkError";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class GitHubHttpError extends Error {
  static override [Symbol.hasInstance] = sharedInstance("GitHubHttpError");
  override readonly name = "GitHubHttpError";
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs?: number;
  readonly rateLimitResetAt?: number;
  readonly requestId?: string;
  constructor(response: GitHubResponse, message?: string) {
    const detail = (response.body as { message?: unknown } | null)?.message;
    super(
      message ?? `GitHub HTTP ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`,
    );
    this.status = response.status;
    this.body = response.body;
    this.retryAfterMs = response.retryAfterMs;
    this.rateLimitResetAt = response.rateLimitResetAt;
    this.requestId = response.requestId;
  }
}

export const GITHUB_WORKSPACE_RETRY_MS = 5 * 60_000;

export class GitHubWorkspaceFault extends Error {
  static override [Symbol.hasInstance] = sharedInstance("GitHubWorkspaceFault");
  override readonly name = "GitHubWorkspaceFault";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function isGitHubWorkspaceFault(error: unknown, githubRequest = false): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (current instanceof GitHubTokenError && (current.status === 401 || current.status === 404))
      return true;
    if (current instanceof GitHubHttpError && current.status >= 500) return true;
    if (current instanceof GitHubNetworkError || current instanceof GitHubWorkspaceFault)
      return true;
    // Why: A rate limit names its own retry time, so it isn't held as a workspace fault.
    if (current instanceof RepositoryUnavailableError && current.retryAt === undefined) return true;
    const { name, code, message, stderr, cause } = current as Record<string, unknown>;
    if (
      (typeof stderr === "string" && isTransientGitError(stderr)) ||
      name === "GitTransportError" ||
      (githubRequest &&
        (name === "TimeoutError" ||
          isTransient({ code }) ||
          (message === "fetch failed" && cause === undefined)))
    )
      return true;
    current = cause;
  }
  return false;
}

export function gitHubReadFault(error: unknown): GitHubWorkspaceFault | null {
  if (error instanceof GitHubWorkspaceFault) return error;
  if (
    isGitHubWorkspaceFault(error, true) ||
    ((error instanceof GitHubHttpError || error instanceof GitHubTokenError) &&
      (error.status === 401 || isTransient(error)))
  )
    return new GitHubWorkspaceFault(error);
  return null;
}

export function githubRateLimitResetAt(error: unknown, now: number, depth = 0): number | null {
  if (typeof error !== "object" || error === null || depth > 3) return null;
  if (error instanceof GitHubHttpError && (error.status === 403 || error.status === 429)) {
    const deadlines = [
      error.rateLimitResetAt,
      error.retryAfterMs === undefined ? undefined : now + error.retryAfterMs,
    ].filter((at): at is number => at !== undefined);
    if (deadlines.length > 0) return Math.max(...deadlines);
  }
  return githubRateLimitResetAt((error as { cause?: unknown }).cause, now, depth + 1);
}
