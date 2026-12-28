import { GitHubTokenError } from "../host-fault";
import { journalCaught } from "../runtime";
import { isTransient } from "../helpers";
import { createFetchGitHubClient, mintInstallationToken, signAppJwt } from "../github";
import type { InstalledApp } from "./github-installation";
import type { GitHubFetch } from "./github-provider";

export function createGitHubInstallationCheck(options: {
  fetch?: GitHubFetch;
  resolve: (repository: string) => Promise<InstalledApp>;
}) {
  return async (
    repository: string,
    access: "read" | "write",
    signal: AbortSignal,
  ): Promise<boolean> => {
    signal.throwIfAborted();
    try {
      const app = await options.resolve(repository);
      if (!app.installationId || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository))
        return false;
      const [owner, repo] = repository.split("/") as [string, string];
      const privateKeyPem = app.privateKeyPem;
      if (!privateKeyPem) return false;
      const client = createFetchGitHubClient((url, init) =>
        (options.fetch ?? fetch)(String(url), { ...init, signal }),
      );
      const jwt = signAppJwt(app.appId, privateKeyPem);
      const registered = await client.request({ method: "GET", path: "/app", token: jwt });
      if (registered.status === 401)
        throw new Error("GitHub rejected the GitHub App key configured on the Paws server.");
      if (
        registered.status !== 200 ||
        !record(registered.body) ||
        String(registered.body.id) !== app.appId ||
        registered.body.client_id !== app.clientId
      )
        return false;
      const installation = await client.request({
        method: "GET",
        path: `/repos/${owner}/${repo}/installation`,
        token: jwt,
      });
      if (
        installation.status !== 200 ||
        !record(installation.body) ||
        String(installation.body.id) !== app.installationId ||
        installation.body.suspended_at != null
      )
        return false;
      await mintInstallationToken({
        client,
        appId: app.appId,
        installationId: app.installationId,
        privateKeyPem,
        owner,
        repo,
        access,
      });
      signal.throwIfAborted();
      if (JSON.stringify(await options.resolve(repository)) !== JSON.stringify(app)) return false;
      return true;
    } catch (caughtError1) {
      signal.throwIfAborted();
      if (!(caughtError1 instanceof GitHubTokenError) || isTransient(caughtError1))
        throw caughtError1;
      journalCaught(caughtError1, "github-installation-check.resolve", null);
      return false;
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
