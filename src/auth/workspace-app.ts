import { join } from "node:path";
import { readSecretFile, removeSecret, saveSecret } from "../credentials";
import { loadGitHubAppCredentials } from "../config";
import { journalCaught } from "../journal";
import {
  activeGithubConnections,
  anyWorkspace,
  repositoryCatalogued,
  repositoryGithubConnections,
  type Db,
} from "../db";

export type ActiveGitHubApp = {
  appId: string;
  clientId: string;
  clientSecret: string;
  privateKeyPem: string;
  installationId: string | null;
  generation: number;
};

export function createWorkspaceGitHubActivation(
  db: Db,
  home: string,
  env: Record<string, string | undefined>,
) {
  const path = (id: string) => join(home, "secrets", `github-connect-${id}`);
  function template(): ActiveGitHubApp {
    const app = loadGitHubAppCredentials(home, env);
    if (!app) throw new Error("Configure the GitHub App on the Paws control plane first.");
    const { privateKeyPem, webhookSecret: _, ...rest } = app;
    if (!privateKeyPem) throw new Error("GitHub App key unavailable.");
    return { ...rest, privateKeyPem, generation: 0 };
  }
  function read<T>(id: string): T {
    const value = readSecretFile(path(id), false);
    if (!value) throw new Error("GitHub activation secret unavailable.");
    return JSON.parse(value) as T;
  }
  function connection(id: string, generation: number): ActiveGitHubApp {
    const stored = read<ActiveGitHubApp>(id);
    const server = loadGitHubAppCredentials(home, env);
    const current =
      server?.privateKeyPem && server.appId === stored.appId && server.clientId === stored.clientId
        ? { privateKeyPem: server.privateKeyPem, clientSecret: server.clientSecret }
        : {};
    return { ...stored, ...current, generation };
  }
  return {
    template,
    read,
    connection,
    async save(id: string, value: unknown) {
      await saveSecret(path(id), JSON.stringify(value), true);
    },
    async remove(id: string) {
      await removeSecret(path(id)).catch((error: unknown) =>
        journalCaught(error, "workspace-app.remove", null, "the unused secret stays stored"),
      );
    },
    async installations(): Promise<ActiveGitHubApp[]> {
      const rows = await activeGithubConnections(db);
      if (rows.length === 0 && !(await anyWorkspace(db))) {
        const app = loadGitHubAppCredentials(home, env);
        return app?.installationId ? [template()] : [];
      }
      return rows.map((row) => connection(row.secret_id, row.generation));
    },
    async resolve(repository: string): Promise<ActiveGitHubApp> {
      const rows = await repositoryGithubConnections(db, repository);
      const catalogued = await repositoryCatalogued(db, repository);
      if (rows.length === 0) {
        if (await anyWorkspace(db)) throw new Error("Connect the workspace GitHub App first.");
        return template();
      }
      if (
        rows.length !== 1 ||
        !rows[0]!.secret_id ||
        (!catalogued &&
          !(JSON.parse(rows[0]!.repositories) as string[]).some(
            (entry) => entry.toLowerCase() === repository.toLowerCase(),
          ))
      )
        throw new Error("Workspace GitHub App scope is unavailable.");
      return connection(rows[0]!.secret_id!, rows[0]!.generation);
    },
  };
}
