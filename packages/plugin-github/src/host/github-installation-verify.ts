import { mintInstallationToken, signAppJwt, type GitHubClient } from "../github";
import type { InstalledApp } from "./github-installation";

export type SetupRefusal = {
  reason: "installation" | "read" | "token";
  repository: string;
};

/* Security: Nothing is stored until this answers null. The app is the registered one, the installation holds each repository, the person can read it, and GitHub gives the app a token for it. */
export async function verifyGitHubInstallation(
  client: GitHubClient,
  app: InstalledApp & { installationId: string },
  repositories: readonly string[],
  userToken: string | null,
  signal: AbortSignal,
): Promise<SetupRefusal | null> {
  const jwt = signAppJwt(app.appId, app.privateKeyPem);
  const registered = await client.request({ method: "GET", path: "/app", token: jwt });
  if (
    registered.status !== 200 ||
    !record(registered.body) ||
    String(registered.body.id) !== app.appId ||
    registered.body.client_id !== app.clientId
  )
    throw new Error("GitHub App identity mismatch.");
  for (const repository of repositories) {
    const path = `/repos/${repository}`;
    const installation = await client.request({
      method: "GET",
      path: `${path}/installation`,
      token: jwt,
    });
    if (
      installation.status !== 200 ||
      !record(installation.body) ||
      String(installation.body.id) !== app.installationId ||
      installation.body.suspended_at != null
    )
      return { reason: "installation", repository };
    if (userToken) {
      const access = await client.request({ method: "GET", path, token: userToken });
      if (access.status !== 200 || !record(access.body)) return { reason: "read", repository };
    }
    const [owner, repo] = repository.split("/") as [string, string];
    try {
      await mintInstallationToken({ client, ...app, owner, repo });
    } catch (caught) {
      if (signal.aborted) throw caught;
      return { reason: "token", repository };
    }
  }
  return null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
