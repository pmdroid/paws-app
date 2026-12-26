import {
  createFetchGitHubClient,
  createGitHubApp,
  repositoriesRequiringUpToDate,
  revokeInstallationToken,
  type GitHubBinding,
  type GitHubClient,
} from "../github";
import { journalCaught } from "../journal";
import type { InstalledApp } from "./github-installation";
import { createGitHubTokenProvider, type GitHubTokenProvider } from "./github-provider";

type Repository = { owner: string; repo: string };

/* Invariant: GitHub as today's callers use it, with the app that `resolve` names for a repository.
 * A connection that is replaced during a call makes the call fail.
 */
export function createGitHubAccess(resolve: (repository: string) => Promise<InstalledApp>) {
  const client = (): GitHubClient => createFetchGitHubClient();
  const unchanged = async (repository: string, before: InstalledApp, appOf = resolve) => {
    if (JSON.stringify(await appOf(repository)) !== JSON.stringify(before))
      throw new Error("GitHub integration replaced.");
  };

  function provider(
    { owner, repo }: Repository,
    access: "read" | "write" = "write",
    appOf = resolve,
  ): GitHubTokenProvider {
    const name = `${owner}/${repo}`;
    const perform = async <T>(operation: (current: GitHubTokenProvider) => Promise<T>) => {
      const before = await appOf(name);
      const { appId, installationId, privateKeyPem } = before;
      const result = await operation(
        createGitHubTokenProvider({ repo: name, access, appId, installationId, privateKeyPem }),
      );
      await unchanged(name, before, appOf);
      return result;
    };
    return {
      source: "app",
      token: (purpose) => perform((current) => current.token(purpose)),
      signIn: (purpose) => perform((current) => current.signIn(purpose)),
      user: () => perform((current) => current.user()),
      botIdentity: () => perform((current) => current.botIdentity()),
    };
  }

  return {
    provider,
    binding(
      repository: Repository,
      access: "read" | "write",
      appOf = resolve,
    ): Required<GitHubBinding> {
      const signedIn = provider(repository, access, appOf);
      return {
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client: client(),
        tokenProvider: { mode: signedIn.source, tokenFor: (purpose) => signedIn.token(purpose) },
      };
    },
    requiringUpToDate: (repositories: readonly Repository[], signal: AbortSignal) =>
      repositoriesRequiringUpToDate({
        repositories,
        client: client(),
        signal,
        token: (repository) => provider(repository, "read").token(),
      }),
    runners: {
      github: {
        async mintInstallationToken(input: {
          repository: string;
          installationId: string;
          access: "read" | "write";
        }) {
          const before = await resolve(input.repository);
          if (before.installationId !== input.installationId)
            throw new Error("GitHub integration unavailable.");
          const { appId, privateKeyPem } = before;
          const app = createGitHubApp({ client: client(), appId, privateKeyPem });
          const token = await app.mintInstallationToken(input);
          await unchanged(input.repository, before);
          return token;
        },
      },
      async installationForRepository(repository: string) {
        try {
          return (await resolve(repository)).installationId ?? null;
        } catch (error) {
          journalCaught(error, "github-access.installationForRepository", null);
          return null;
        }
      },
      revokeToken: (token: string) => revokeInstallationToken(client(), token),
      checkpointBot(repository: string) {
        const [owner, repo] = repository.split("/") as [string, string];
        return provider({ owner, repo }, "read").botIdentity();
      },
    },
  };
}
