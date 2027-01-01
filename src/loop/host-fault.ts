import { isTransient, isTransientGitError } from "../core";
import { RepositoryUnavailableError } from "../git";
import { CodeHostError, isCodeHostError } from "../plugins";

export const UPSTREAM_MAIN_REF = "refs/paws/upstream-main";
export const GITHUB_WORKSPACE_RETRY_MS = 5 * 60_000;

export function isGitHubWorkspaceFault(error: unknown, githubRequest = false): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (isCodeHostError(current)) return current.code === "unavailable";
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

export function gitHubReadFault(error: unknown): CodeHostError | null {
  if (isCodeHostError(error) && (error.code === "rate_limited" || error.code === "unavailable"))
    return error;
  if (isGitHubWorkspaceFault(error, true) || (isCodeHostError(error) && error.status === 401))
    return new CodeHostError(
      "unavailable",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  return null;
}

export function hostRetryAt(error: unknown): number | null {
  for (
    let current = error, depth = 0;
    current instanceof Error && depth < 4;
    depth++, current = current.cause
  ) {
    if (isCodeHostError(current) && current.code === "rate_limited")
      return current.retryAtMs ?? null;
    if (current instanceof RepositoryUnavailableError && current.retryAt !== undefined)
      return current.retryAt;
  }
  return null;
}
