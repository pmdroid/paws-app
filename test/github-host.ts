import { createCodeHostContext } from "../src/auth";
import {
  createGitHubAccess,
  createGitHubCodeHost,
  createGitHubInstallationCheck,
  gitHubDelivery,
} from "../packages/plugin-github/src/host";
import { loadGitHubAppCredentials } from "../src/config";
import type { GitHubDelivery } from "../packages/plugin-github/src/github";
import type { CodeHostContext } from "../src/plugins";
import type { ServerOptions } from "../src/server";
import { handleCodeHostWebhook } from "../src/server/code-host-webhook";

export {
  createGitHubTokenProvider,
  MISSING_GITHUB_APP_MESSAGE,
} from "../packages/plugin-github/src/host/github-provider";
export { createGitHubAccess, createGitHubInstallationCheck };

type Host = NonNullable<ServerOptions["codeHost"]>;
type Secrets = string | null | readonly string[] | (() => Promise<readonly string[]>);

/* Invariant: The app that the environment names, as on a Paws without a workspace. */
export const environmentApp =
  (home: string, env: Record<string, string | undefined>) => async () => {
    const app = loadGitHubAppCredentials(home, env)!;
    return { ...app, privateKeyPem: app.privateKeyPem!, generation: 0 };
  };

export const noApp = async (): Promise<never> => {
  throw new Error("No GitHub App is scripted");
};

export const notInstalled = createGitHubInstallationCheck({ resolve: noApp });

function secretContext(secrets: Secrets): CodeHostContext {
  const read = async () => (typeof secrets === "function" ? secrets() : [secrets ?? []].flat());
  const none = async () => {
    throw new Error("Only webhook secrets are scripted");
  };
  return {
    shared: {
      settings: none,
      saveSettings: none,
      saveSecret: none,
      secret: async (name) =>
        (await read())[["webhook-secret", "pending-webhook-secret"].indexOf(name)] ?? null,
    },
    connections: { list: async () => [], save: none, secret: async () => null, remove: none },
    now: Date.now,
  };
}

type Inbox = {
  accept: (delivery: GitHubDelivery) => Promise<unknown>;
  issues?: (body: unknown, request: Request) => Promise<Response | null>;
};

/* Invariant: The real GitHub plugin with scripted secrets, or with those of a Paws home. */
export function gitHubHost(
  from:
    | Secrets
    | {
        store?: Parameters<typeof createCodeHostContext>[0]["db"];
        home: string;
        env?: Record<string, string | undefined>;
      },
  inbox?: Inbox,
): Host {
  const context =
    from && typeof from === "object" && "home" in from
      ? createCodeHostContext({ db: from.store!, home: from.home, env: from.env ?? {} })
      : secretContext(from as Secrets);
  return {
    plugin: createGitHubCodeHost(),
    context,
    check: async () => false,
    ...(inbox && {
      inbox: {
        accept: (raw) => inbox.accept(gitHubDelivery(raw)),
        ...(inbox.issues && {
          issues: (raw, original) => inbox.issues!(gitHubDelivery(raw).body, original),
        }),
      },
    }),
  };
}

export const postGitHubWebhook = (
  request: Request,
  secrets: Secrets,
  inbox?: Inbox,
  refresh: () => Promise<void> = async () => {},
) => handleCodeHostWebhook(request, gitHubHost(secrets, inbox), { enabled: true, refresh });
