import {
  githubRateLimitResetAt,
  GitHubHttpError,
  GitHubTokenError,
  gitHubReadFault,
} from "../../host-fault";
import { appCommitBot, retryAfterMs, githubHttpsUrl } from "../../helpers";
import {
  type AppBotIdentity,
  type CodeHost,
  type HostAnswer,
  type RepositoryAccess,
} from "../../../../../src/plugins/api";
import { checkedAgentRead, createAgentRead } from "../agent-read";
import { splitRepository } from "../token";
import type { TokenPurpose, TokenSignIn } from "./types";

export type GitHubRepositoryAccess = RepositoryAccess & Required<Pick<CodeHost, "agentRead">>;

export type GitHubAccount = {
  signIn(purpose: TokenPurpose, signal?: AbortSignal): Promise<TokenSignIn>;
  botIdentity?(): Promise<AppBotIdentity>;
  /* Invariant: Changes with the GitHub App and its installation, so no kept token outlives either. */
  connection?(): Promise<string>;
};

export function createGitHubRepositoryAccess(options: {
  account(
    repository: { owner: string; repo: string; remoteUrl: string },
    access: "read" | "write",
  ): GitHubAccount | null;
  now?: () => number;
}): GitHubRepositoryAccess {
  const now = options.now ?? Date.now;
  const agentRead = createAgentRead(now);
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
        const { token, expiresAt } = await account.signIn("push", signal);
        return { url, signIn: { username: "x-access-token", token, expiresAt } };
      }),
    bot: (repository, { signal } = {}) =>
      answer(repository, "read", signal, async (account) => {
        if (!account.botIdentity) throw new Error("GitHub App bot authority is unavailable.");
        return appCommitBot(await account.botIdentity());
      }),
    agentRead: async (repository, request, { signal } = {}) => {
      const read = checkedAgentRead(request);
      if (read.state !== "ready") return read;
      return answer(repository, "read", signal, (account) =>
        agentRead(repository, account, read.value, signal),
      );
    },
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
