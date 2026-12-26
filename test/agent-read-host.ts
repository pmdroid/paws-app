import type { GitHubApp } from "../packages/plugin-github/src/github";
import type { CodeHost } from "../src/plugins";

type TokenFor = NonNullable<CodeHost["agentReadToken"]>;

/* Invariant: A code host whose read tokens come from the scripted GitHub App. */
export function agentReadTokenFrom(
  github: GitHubApp,
  installationOf: (repository: string) => string | null = () => "7",
): TokenFor {
  return async (repository) => {
    const installationId = installationOf(repository);
    if (!installationId)
      return {
        state: "refused",
        message: `The GitHub App installation does not cover ${repository}.`,
      };
    const { token, expiresAt } = await github.mintInstallationToken({
      access: "agent_read",
      repository,
      installationId,
    });
    return { state: "ready", value: { hostname: "github.com", token, expiresAt } };
  };
}
