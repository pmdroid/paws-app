import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  gitHubWebhookSecrets,
  gitHubWebhookSecret,
  loadGitHubAppCredentials,
  saveGitHubAppFields,
} from "../config";
import { refreshStoredSecrets } from "../credentials";
import {
  activeGithubConnectionsSteps,
  advanceGithubConnectionSteps,
  anyWorkspaceSteps,
  ensureGithubConnectionSteps,
  githubConnectionSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import type { CodeHostContext, HostConnection } from "../plugins";
import { createWorkspaceGitHubActivation, type ActiveGitHubApp } from "./workspace-app";

const APP_SECRETS = {
  "private-key": "privateKeyPem",
  "client-secret": "clientSecret",
  "webhook-secret": "webhookSecret",
  "pending-webhook-secret": "pendingWebhookSecret",
} as const;
const settingsSchema = z.object({ appId: z.string(), clientId: z.string() });
const detailsSchema = z.object({ installationId: z.string() });

/* Invariant: What the code host plugin reads and writes is stored where Paws always stored it, so
 * an existing installation stays connected.
 */
export function createCodeHostContext(options: {
  db: Db;
  home: string;
  env: Record<string, string | undefined>;
  now?: () => number;
}): CodeHostContext {
  const { db, home, env } = options;
  const activation = createWorkspaceGitHubActivation(db, home, env);
  const app = () => loadGitHubAppCredentials(home, env);
  const readers: Record<string, () => string | null | undefined> = {
    "private-key": () => app()?.privateKeyPem,
    "client-secret": () => app()?.clientSecret,
    "webhook-secret": () => gitHubWebhookSecret(home, env),
    "pending-webhook-secret": () =>
      gitHubWebhookSecrets(home, env).find((secret) => secret !== gitHubWebhookSecret(home, env)),
  };

  /* Why: A connection made with another app than the one of today keeps the app it was made with. */
  function appOf(secretId: string): { appId?: string } {
    try {
      const { appId, clientId } = activation.read<ActiveGitHubApp>(secretId);
      const current = app();
      const same =
        current?.privateKeyPem && current.appId === appId && current.clientId === clientId;
      return same ? {} : { appId };
    } catch (error) {
      journalCaught(error, "code-host-context.appOf", null);
      return {};
    }
  }

  return {
    shared: {
      settings: async () => {
        const current = app();
        return current && { appId: current.appId, clientId: current.clientId };
      },
      saveSettings: async (value) => saveGitHubAppFields(home, settingsSchema.parse(value)),
      secret: async (name) => readers[name]?.() ?? null,
      async saveSecret(name, value) {
        if (!(name in APP_SECRETS)) throw new Error(`Paws stores no ${name} for the code host.`);
        await refreshStoredSecrets();
        await saveGitHubAppFields(home, { [APP_SECRETS[name as keyof typeof APP_SECRETS]]: value });
      },
    },
    connections: {
      async list(): Promise<readonly HostConnection[]> {
        const [rows, any] = await db.run(function* (q) {
          return [yield* activeGithubConnectionsSteps(q), yield* anyWorkspaceSteps(q)] as const;
        });
        const installationId = any ? null : app()?.installationId;
        // Why: Without a workspace the app from the environment is the only connection.
        if (installationId)
          return [
            {
              id: "",
              workspaceId: "",
              account: null,
              repositories: [],
              generation: 0,
              details: { installationId },
            },
          ];
        return rows.map((row) => ({
          id: row.workspaceId,
          workspaceId: row.workspaceId,
          account: null,
          repositories: row.repositories,
          generation: row.generation,
          details: { installationId: row.installationId, ...appOf(row.secretId) },
        }));
      },
      async save({ workspaceId, generation, repositories, details }, secret) {
        const { installationId } = detailsSchema.parse(details);
        const secretId = secret === undefined ? null : randomUUID();
        if (secretId) await activation.save(secretId, JSON.parse(secret!));
        const { saved, before } = await db.transaction(function* (q) {
          yield* ensureGithubConnectionSteps(q, workspaceId);
          const row = (yield* githubConnectionSteps(q, workspaceId))!;
          const advanced = yield* advanceGithubConnectionSteps(q, {
            workspaceId,
            expectedGeneration: generation - 1,
            secretId: secretId ?? row.secret_id,
            actorId: null,
            installationId,
            repositories,
          });
          return { saved: advanced, before: row.secret_id };
        });
        const unused = saved ? secretId && before : secretId;
        if (unused) await activation.remove(unused);
        return saved ? "saved" : "conflict";
      },
      async secret(id) {
        const row = await db.run((q) => githubConnectionSteps(q, id));
        return row?.secret_id ? JSON.stringify(activation.read(row.secret_id)) : null;
      },
      async remove(id) {
        const removed = await db.transaction(function* (q) {
          const row = yield* githubConnectionSteps(q, id);
          if (!row) return null;
          const cleared = yield* advanceGithubConnectionSteps(q, {
            workspaceId: id,
            expectedGeneration: row.generation,
            secretId: null,
            actorId: null,
            installationId: null,
            repositories: [],
          });
          if (!cleared) throw new Error("The connection changed. Try again.");
          return row.secret_id;
        });
        if (removed) await activation.remove(removed);
      },
    },
    now: options.now ?? Date.now,
  };
}
