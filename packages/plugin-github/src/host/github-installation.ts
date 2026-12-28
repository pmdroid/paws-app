import { missingPermissions, signAppJwt, type GitHubClient } from "../github";
import { mapLimited } from "../helpers";

/* Invariant: The app as one connection uses it. */
export type InstalledApp = {
  appId: string;
  clientId: string;
  privateKeyPem: string;
  installationId?: string | null;
};

export async function discoverGitHubInstallation(
  client: GitHubClient,
  app: InstalledApp,
  repositories: readonly string[],
  signal: AbortSignal,
) {
  if (
    repositories.some(
      (repository) =>
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
        repository.split("/").some((part) => part === "." || part === ".."),
    )
  )
    throw new Error("Repository access contains an invalid repository name.");
  const token = signAppJwt(app.appId, app.privateKeyPem);
  const registered = await client.request({ method: "GET", path: "/app", token });
  if (
    registered.status !== 200 ||
    !record(registered.body) ||
    String(registered.body.id) !== app.appId ||
    registered.body.client_id !== app.clientId ||
    typeof registered.body.slug !== "string" ||
    !/^[a-z0-9-]+$/.test(registered.body.slug)
  )
    throw new Error("The GitHub App could not be checked.");
  const installationUrl = `https://github.com/apps/${registered.body.slug}/installations/new`;
  let installationId: string | null = null;
  let installed = repositories.length > 0;
  const withoutAccess: { repository: string; missingPermissions: string[] }[] = [];
  const responses = await mapLimited(repositories, 8, (repository) =>
    client.request({
      method: "GET",
      path: `/repos/${repository.split("/").map(encodeURIComponent).join("/")}/installation`,
      token,
    }),
  );
  for (const [index, response] of responses.entries()) {
    const repository = repositories[index]!;
    if (response.status === 404) {
      installed = false;
      withoutAccess.push({ repository, missingPermissions: [] });
      continue;
    }
    if (
      response.status !== 200 ||
      !record(response.body) ||
      !Number.isSafeInteger(response.body.id) ||
      Number(response.body.id) <= 0 ||
      String(response.body.app_id) !== app.appId
    )
      throw new Error("The GitHub installation could not be checked.");
    const id = String(response.body.id);
    if (installationId !== null && installationId !== id)
      throw new Error(
        "Ask an owner to review repository access. These repositories use different GitHub installations.",
      );
    installationId = id;
    const suspended = response.body.suspended_at != null;
    if (suspended) installed = false;
    const missing = missingPermissions(response.body.permissions);
    if (suspended || missing.length)
      withoutAccess.push({ repository, missingPermissions: missing });
  }
  signal.throwIfAborted();
  return { installationId, installationUrl, installed, withoutAccess };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
