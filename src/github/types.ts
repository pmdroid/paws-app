import type { Readiness } from "./readiness";
export const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;
export const TOKEN_TTL_SKEW_MS = 30 * 1000;

/** Permissions the Paws GitHub App installation token is allowed to hold. */
export const INSTALLATION_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "write",
  issues: "write",
} as const;

export const AGENT_READ_PERMISSIONS = {
  contents: "read",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
  pull_requests: "read",
  issues: "read",
} as const;

export const ACTIONS_RERUN_PERMISSIONS = {
  actions: "write",
  contents: "read",
  metadata: "read",
} as const;

export const UPSTREAM_MAIN_REF = "refs/paws/upstream-main";

export type GitHubMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type GitHubResponse = {
  status: number;
  body: unknown;
  link?: string;
  retryAfterMs?: number;
  rateLimitResetAt?: number;
  requestId?: string;
};

/**
 * REST client. Tests pass a fake. Production uses {@link createFetchGitHubClient}.
 * Callers must not log `token`.
 */
export interface GitHubClient {
  request(input: {
    method: GitHubMethod;
    path: string;
    token: string;
    body?: unknown;
    signal?: AbortSignal;
    /** `"text"` returns the body as a string and follows a redirect without the token (log downloads). */
    accept?: "text" | "diff" | "zip";
    uploads?: boolean;
  }): Promise<GitHubResponse>;
}

export type CiCheckState = "passed" | "failed" | "running" | "skipped";

/** One check on a pull request's head commit, as Paws shows it and hands it to the agent. */
export type CiCheck = {
  name: string;
  state: CiCheckState;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** The end of a failing check's log, or null when it passed or nothing was readable. */
  logTail: string | null;
  /** `actions` for a GitHub Actions job log, `summary` for the check's summary text. */
  logSource: "actions" | "summary" | null;
};

export type GitExec = (
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export type AppCredentials = {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  owner: string;
  repo: string;
};

export class GitHubTokenError extends Error {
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
  override readonly name = "GitHubNetworkError";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** HTTP and GraphQL failures retain the response for the shared retry classifier. */
export class GitHubHttpError extends Error {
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

export class SquashServerError extends GitHubHttpError {}

export class BranchMovedError extends Error {
  constructor(
    readonly branch: string,
    readonly tip: string | null,
  ) {
    super(`${branch} moved to ${tip ? tip.slice(0, 7) : "nothing"} on GitHub`);
    this.name = "BranchMovedError";
  }
}

export class NothingToPublishError extends Error {
  constructor(
    readonly branch: string,
    readonly reason: string,
  ) {
    super(`${branch} has no commits ahead of main`);
    this.name = "NothingToPublishError";
  }
}

export class ClosedPullAtHeadError extends NothingToPublishError {
  constructor(
    branch: string,
    readonly pullNumber: number,
  ) {
    super(branch, `PR #${pullNumber} was closed without merging at this head`);
    this.message = `${branch}: PR #${pullNumber} was closed without merging at this head`;
    this.name = "ClosedPullAtHeadError";
  }
}

/**
 * An open pull request on the item's branch that is not the item's own, as when a reused key gives
 * a new item an older item's branch. Paws neither pushes to the branch nor changes the pull request.
 */
export class ForeignPullError extends Error {
  constructor(
    readonly branch: string,
    readonly pullNumber: number,
    readonly url: string | null = null,
  ) {
    super(
      `Branch ${branch} already has open pull request #${pullNumber}${url ? ` (${url})` : ""}, which belongs to other work. Paws did not push to the branch or change the pull request.`,
    );
    this.name = "ForeignPullError";
  }
}

export class MergedPullAtHeadError extends Error {
  constructor(
    readonly pullNumber: number,
    readonly mergeSha: string | null,
    readonly url: string | null = null,
  ) {
    super(`PR #${pullNumber} was already merged at this head`);
    this.name = "MergedPullAtHeadError";
  }
}

export class PullRequestWithheldError extends Error {
  constructor(readonly pullNumber: number | null = null) {
    super("Paws withheld the pull request text because access to a Connections read changed");
    this.name = "PullRequestWithheldError";
  }
}

export async function assertPullRequestPublishable(
  input: { publishable?: () => Promise<boolean> },
  pullNumber: number | null = null,
): Promise<void> {
  if (input.publishable && !(await input.publishable().catch(() => false)))
    throw new PullRequestWithheldError(pullNumber);
}

export class GitCommandError extends Error {
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, message = `git ${args.join(" ")} failed`) {
    super(message);
    this.name = "GitCommandError";
    this.args = args;
    this.stderr = stderr;
  }
}

export type OpenedPull = {
  number: number;
  url: string | null;
  body: string;
  evidence?: string;
  memberRefused?: { login: string; status: number };
};

export type PullRequestMember = { login: string; token: string };

export type PublishResult =
  | {
      published: true;
      branch: string;
      head: string;
      pull: OpenedPull;
    }
  | { published: false; reason: string };

export type SerialMergeResult = {
  merged: boolean;
  outcome:
    | "merged"
    | "waiting"
    | "rejected"
    | "blocked"
    | "invalid"
    | "exhausted"
    | "conflict"
    | "rebase_failed"
    | "push_rejected"
    | "sha_moved"
    | "merge_denied"
    | "unknown"
    | "dirty"
    | "fix_failed"
    | "ci_failed";
  branch: string;
  base?: string;
  head?: string;
  sha?: string;
  summary?: string;
  message?: string;
  status?: number;
  reason?: string;
  failedChecks?: {
    name: string;
    url: string | null;
    logTail?: string | null;
    failsOnBase?: boolean;
  }[];
  /** The files a rebase conflict stopped on. */
  conflictFiles?: string[];
  /** Every check on the head when CI failed, with the failing checks' log tails. */
  checks?: CiCheck[];
  /** The readiness read just before the squash, set when it stopped the squash. */
  readiness?: Readiness;
};
