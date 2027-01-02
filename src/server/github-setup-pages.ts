import type { Db } from "../db";
import { authorizeHostedGitHubUser, githubAppAuthorization, createCodeHostContext } from "../auth";
import type { CodeHostPlugin, GitHubSetupCalls, HostConnection } from "../plugins";
import type { WorkspaceMode } from "../workspace";
import { createHostedGitHubConnect } from "./github-connect";
import { createInstallationRepositoryCache } from "./github-installation-cache";
import { createGitHubStatusCache } from "./github-status-cache";
import { createRepositorySetup, type HostUserSignIn } from "./repository-setup";

type Workspace = {
  mode: WorkspaceMode;
  origin: string;
  repositoryTeams(
    request: Request,
    signal: AbortSignal,
  ): Promise<{ id: string; name: string; key: string }[]>;
};

export const gitHubUserSignIn = (http?: typeof fetch): HostUserSignIn => ({
  authorizationUrl: githubAppAuthorization,
  user: (input) => authorizeHostedGitHubUser({ ...input, fetch: http }),
});

/* Invariant: GitHub's setup pages and callbacks at their addresses of today. The code host plugin
 * answers with them.
 */
export function createGitHubSetupPages(options: {
  store: Db;
  home: string;
  github: GitHubSetupCalls;
  host: () => CodeHostPlugin | null;
  repositories: Parameters<typeof createInstallationRepositoryCache>[0]["read"];
  workspace: () => Promise<Workspace>;
  vmProviders: (workspaceId: string) => Promise<string[]>;
  /* Why: Where webhooks reach Paws, from PAWS_WEBHOOK_URL. Null when they can't. Without it, the page's own address. */
  webhookOrigin?: string | null;
}) {
  const cache = createGitHubStatusCache();
  const installations = createInstallationRepositoryCache({ read: options.repositories });
  return {
    async connect(request: Request): Promise<Response | null> {
      const host = options.host();
      if (!host?.repositorySetup) return null;
      const { definition, label, repositorySetup } = host;
      const workspace = await options.workspace();
      const local = workspace.mode === "local";
      const shared = {
        store: options.store,
        home: options.home,
        page: `/workspace/plugins/${definition.kind}/${definition.name}`,
        // Security: A local Paws has two names for itself. `refuseLocalRequest` let only those two or its private network address through.
        origin: local ? new URL(request.url).origin : workspace.origin,
        mode: workspace.mode,
        cache,
      };
      const setup = createRepositorySetup({
        ...shared,
        host: { label, repositorySetup },
        policyHost: (connection) =>
          host.host(createCodeHostContext({ db: options.store, home: options.home }), connection),
        signIn: gitHubUserSignIn(),
        installations,
        vmProviders: options.vmProviders,
        teams: (setupRequest, signal) => workspace.repositoryTeams(setupRequest, signal),
      });
      return (
        (await setup(request)) ??
        createHostedGitHubConnect({
          ...shared,
          github: options.github,
          repositories: repositorySetup,
          ...(options.webhookOrigin !== undefined ? { webhookOrigin: options.webhookOrigin } : {}),
        })(request)
      );
    },
    repositoriesChanged: (connection: HostConnection) => installations.refresh(connection),
    sweep: () => installations.sweep(),
  };
}
