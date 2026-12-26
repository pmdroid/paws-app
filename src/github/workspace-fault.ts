import { isTransient, isTransientGitError } from "../core";
import { RepositoryUnavailableError } from "../git";
import { GitHubHttpError, GitHubNetworkError, GitHubTokenError } from "./types";

export const GITHUB_WORKSPACE_RETRY_MS = 5 * 60_000;

export class GitHubWorkspaceFault extends Error {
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
