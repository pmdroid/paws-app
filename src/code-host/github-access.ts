import {
  branchContains,
  checkRepositoryReadAccess,
  checkRepositoryWriteAccess,
  createFetchGitHubClient,
  createGitHubApp,
  createGitHubRepositoryAccess,
  createRunnerReleaseLookup,
  githubSourceRepository,
  readCollaboratorPermission,
  readCommit,
  readRef,
  repositoriesRequiringUpToDate,
  revokeInstallationToken,
  type GitHubBinding,
  type GitHubClient,
} from "../github";
import { journalCaught } from "../journal";
import type { InstalledApp } from "./github-installation";
import { boundGitHubHost } from "./github";
import { createGitHubInstallationCheck } from "./github-installation-check";
import { createGitHubTokenProvider, type GitHubTokenProvider } from "./github-provider";
import { gitHubRepository } from "./github-repository";

type Repository = { owner: string; repo: string };
type Remote = Repository & { remoteUrl: string };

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

  function binding(repository: Repository, access: "read" | "write"): Required<GitHubBinding> {
    const signedIn = provider(repository, access);
    return {
      appId: "",
      installationId: "",
      privateKeyPem: "",
      client: client(),
      tokenProvider: { mode: signedIn.source, tokenFor: (purpose) => signedIn.token(purpose) },
    };
  }
  const reading = (repository: Repository) => ({ ...binding(repository, "read"), ...repository });
  const repositoryAccess = (appOf = resolve) =>
    createGitHubRepositoryAccess({
      account: (repository, access) => provider(repository, access, appOf),
    });
  const access = repositoryAccess();

  return {
    provider,
    access,
    /* Invariant: Signs in with another app than `resolve` names, like the one of a workspace. */
    accessWith: repositoryAccess,
    installed: createGitHubInstallationCheck({ resolve }),
    token: (repository: Repository, mode: "read" | "write") => provider(repository, mode).token(),
    botIdentity: (repository: Repository) => provider(repository, "read").botIdentity(),
    host: (repository: Remote, mode: "read" | "write") =>
      boundGitHubHost(binding(repository, mode), access),
    repository: (repository: Remote) => gitHubRepository(binding(repository, "write"), repository),
    async canReach(repository: Repository, mode: "read" | "write", signal: AbortSignal) {
      const signedIn = provider(repository, mode);
      return (mode === "read" ? checkRepositoryReadAccess : checkRepositoryWriteAccess)({
        ...repository,
        token: await signedIn.token(),
        app: signedIn.source === "app",
        signal,
      });
    },
    memberPermission: (repository: Repository, login: string) =>
      readCollaboratorPermission({ ...reading(repository), login }),
    commits: (repository: Repository) => ({
      ref: (ref: string, signal: AbortSignal) => readRef({ ...reading(repository), ref, signal }),
      contains: async (tip: string, sha: string, signal: AbortSignal) =>
        (await branchContains({ ...reading(repository), branch: tip, sha, signal })).contains,
      commit: (sha: string, signal: AbortSignal) =>
        readCommit({ ...reading(repository), sha, signal }),
    }),
    source: (repository: Repository) =>
      githubSourceRepository(repository, () => reading(repository)),
    releases: (locate: (name: string) => Repository | null) =>
      createRunnerReleaseLookup((name) => {
        const repository = locate(name);
        return repository && reading(repository);
      }),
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
    },
  };
}
