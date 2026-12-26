import {
  appCommitBot,
  retryAfterMs,
  type AppBotIdentity,
  type HostAnswer,
  type RepositoryAccess,
} from "../../core";
import { githubHttpsUrl } from "../branch";
import { githubRateLimitResetAt } from "../client";
import { splitRepository } from "../token";
import { GitHubHttpError, GitHubTokenError } from "../types";
import { gitHubReadFault } from "../workspace-fault";
import type { TokenPurpose, TokenSignIn } from "./types";

export type GitHubAccount = {
  signIn(purpose: TokenPurpose): Promise<TokenSignIn>;
  botIdentity?(): Promise<AppBotIdentity>;
};

export function createGitHubRepositoryAccess(options: {
  account(
    repository: { owner: string; repo: string; remoteUrl: string },
    access: "read" | "write",
  ): GitHubAccount | null;
  now?: () => number;
}): RepositoryAccess {
  const now = options.now ?? Date.now;
  const answer = async <T>(
    repository: string,
    access: "read" | "write",
    signal: AbortSignal | undefined,
    read: (account: GitHubAccount, remoteUrl: string) => Promise<T>,
  ): Promise<HostAnswer<T>> => {
    signal?.throwIfAborted();
    try {
      const { owner, repo } = splitRepository(repository);
      const remoteUrl = githubHttpsUrl(owner, repo);
      const account = options.account({ owner, repo, remoteUrl }, access);
      if (account === null)
        return {
          state: "refused",
          message: `The GitHub App installation does not cover ${repository}.`,
        };
      const value = await read(account, remoteUrl);
      signal?.throwIfAborted();
      return { state: "ready", value };
    } catch (error) {
      signal?.throwIfAborted();
      const failed = failedAnswer(error, now());
      if (failed === null) throw error;
      return failed;
    }
  };
  return {
    gitAccess: (repository, mode, { signal } = {}) =>
      answer(repository, mode, signal, async (account, url) => {
        const { token, expiresAt } = await account.signIn("push");
        return { url, signIn: { username: "x-access-token", token, expiresAt } };
      }),
    bot: (repository, { signal } = {}) =>
      answer(repository, "read", signal, async (account) => {
        if (!account.botIdentity) throw new Error("GitHub App bot authority is unavailable.");
        return appCommitBot(await account.botIdentity());
      }),
  };
}

export function failedAnswer(
  error: unknown,
  now: number,
): Exclude<HostAnswer<never>, { state: "ready" }> | null {
  const message = error instanceof Error ? error.message : String(error);
  // Why: Paws waits out GitHub's 401 and 404 on a sign-in, because an outage answers with them too.
  if (gitHubReadFault(error) !== null) {
    const retryAfter = retryAfterMs(error);
    const retryAt =
      githubRateLimitResetAt(error, now) ?? (retryAfter === null ? null : now + retryAfter);
    return { state: "unavailable", message, ...(retryAt === null ? {} : { retryAt }) };
  }
  if (error instanceof GitHubTokenError || error instanceof GitHubHttpError)
    return { state: "refused", message };
  return null;
}
