import { CodeHostError } from "../../../src/plugins/api";
import { isTransient, rateLimitedBody } from "./helpers";
import { redact } from "./git";
export const UPSTREAM_MAIN_REF = "refs/paws/upstream-main";

export type GitHubResponse = {
  status: number;
  body: unknown;
  link?: string;
  retryAfterMs?: number;
  rateLimitResetAt?: number;
  requestId?: string;
};

export const GITHUB_WORKSPACE_RETRY_MS = 5 * 60_000;

function failure(response?: GitHubResponse, token = false) {
  if (!response) return "refused";
  const { status, body, retryAfterMs, rateLimitResetAt } = response;
  if (
    status === 429 ||
    (status === 403 &&
      (retryAfterMs !== undefined || rateLimitResetAt !== undefined || rateLimitedBody(body))) ||
    rateLimitedBody((body as { errors?: unknown } | null)?.errors)
  )
    return "rate_limited";
  if (status >= 500 || (token && (status === 401 || status === 404))) return "unavailable";
  return "refused";
}

function retryAt(response: GitHubResponse | undefined, now: number): number | undefined {
  if (!response || failure(response) !== "rate_limited") return undefined;
  const { retryAfterMs, rateLimitResetAt } = response;
  if (retryAfterMs === undefined) return rateLimitResetAt;
  return Math.max(now + retryAfterMs, rateLimitResetAt ?? 0);
}

// Only compute the relative delay for consumers that need one. Re-adding it to a later
// clock reading would incorrectly move GitHub's absolute reset time.
function retryDelay(response?: GitHubResponse) {
  if (response?.rateLimitResetAt === undefined) return response?.retryAfterMs;
  return Math.max(response.retryAfterMs ?? 0, response.rateLimitResetAt - Date.now());
}

export class GitHubTokenError extends CodeHostError {
  readonly body?: { message: string };
  readonly retryAfterMs?: number;
  constructor(message: string, response?: GitHubResponse) {
    super(failure(response, true), redact("", message), {
      status: response?.status,
      retryAtMs: retryAt(response, Date.now()),
    });
    this.retryAfterMs = retryDelay(response);
    const detail = (response?.body as { message?: unknown } | null)?.message;
    if (typeof detail === "string") this.body = { message: redact("", detail) };
  }
}

export class GitHubNetworkError extends CodeHostError {
  constructor(cause: unknown, token = "") {
    super("unavailable", redact(token, cause instanceof Error ? cause.message : String(cause)));
  }
}

export class GitHubHttpError extends CodeHostError {
  override readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs?: number;
  readonly rateLimitResetAt?: number;
  readonly retryAfterHeaderMs?: number;
  readonly requestId?: string;
  constructor(response: GitHubResponse, message?: string) {
    const detail = (response.body as { message?: unknown } | null)?.message;
    super(
      failure(response),
      redact(
        "",
        message ??
          `GitHub HTTP ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`,
      ),
      { status: response.status, retryAtMs: retryAt(response, Date.now()) },
    );
    this.status = response.status;
    this.body = response.body;
    this.retryAfterMs = retryDelay(response);
    this.retryAfterHeaderMs = response.retryAfterMs;
    this.rateLimitResetAt = response.rateLimitResetAt;
    this.requestId = response.requestId;
  }
}

export class BranchMovedError extends CodeHostError {
  constructor(branch: string, tip: string | null) {
    super("branch_moved", `${branch} moved to ${tip ? tip.slice(0, 7) : "nothing"} on GitHub`, {
      branch,
      tip,
    });
  }
}

export function gitHubReadFault(error: unknown): CodeHostError | null {
  if (error instanceof CodeHostError && isTransient(error)) return error;
  if (isTransient(error) || (error instanceof GitHubHttpError && error.status === 401))
    return new GitHubNetworkError(error);
  return null;
}

export function githubRateLimitResetAt(error: unknown, now: number, depth = 0): number | null {
  if (!(error instanceof Error) || depth > 3) return null;
  if (error instanceof GitHubHttpError && error.code === "rate_limited")
    return (
      retryAt(
        {
          status: error.status,
          body: error.body,
          retryAfterMs: error.retryAfterHeaderMs,
          rateLimitResetAt: error.rateLimitResetAt,
        },
        now,
      ) ?? null
    );
  return githubRateLimitResetAt(error.cause, now, depth + 1);
}
