import type { Db } from "../db";
import type { HostConnection } from "../plugins";
import { createHostedGitHubConnect } from "./github-connect";
import { createInstallationRepositoryCache } from "./github-installation-cache";
import { createGitHubRepositorySetup } from "./github-repository-setup";
import type { GitHubSetupCalls } from "./github-setup-calls";
import { createGitHubStatusCache } from "./github-status-cache";

type Workspace = {
  origin: string;
  repositoryTeams(
    request: Request,
    signal: AbortSignal,
  ): Promise<{ id: string; name: string; key: string }[]>;
};

/* Invariant: GitHub's setup pages and callbacks at their addresses of today. The code host plugin
 * answers with them.
 */
export function createGitHubSetupPages(options: {
  store: Db;
  home: string;
  env: Record<string, string | undefined>;
  github: GitHubSetupCalls;
  repositories: Parameters<typeof createInstallationRepositoryCache>[0]["read"];
  workspace: () => Promise<Workspace>;
}) {
  const cache = createGitHubStatusCache();
  const installations = createInstallationRepositoryCache({ read: options.repositories });
  return {
    async connect(request: Request): Promise<Response | null> {
      const workspace = await options.workspace();
      const shared = {
        store: options.store,
        home: options.home,
        env: options.env,
        github: options.github,
        origin: workspace.origin,
        cache,
      };
      const setup = createGitHubRepositorySetup({
        ...shared,
        installations,
        teams: (setupRequest, signal) => workspace.repositoryTeams(setupRequest, signal),
      });
      return (await setup(request)) ?? createHostedGitHubConnect(shared)(request);
    },
    repositoriesChanged: (connection: HostConnection) => installations.refresh(connection),
    sweep: () => installations.sweep(),
  };
}
