import { expect, test } from "bun:test";
import type { z } from "zod";
import { send } from "../src/http-contract";
import { gitHubContracts as routes } from "../src/server";
import type { RepositoryWithoutAccess, GitHubSetupCalls } from "../src/plugins";

type Reply<Name extends keyof typeof routes> = z.infer<(typeof routes)[Name]["responses"][200]>;
type Matches<Expected, Actual extends Expected> = Actual;
type Status = {
  status: string;
  requiresSignIn?: boolean;
  installationUrl?: string;
  repositoryCount?: number;
  withoutAccess?: RepositoryWithoutAccess[];
  lastDelivery?: { event: string; receivedAt: number } | null;
};
type App = Pick<GitHubSetupCalls, "permissions" | "events"> & {
  configured: boolean;
  canManage: boolean;
  webhookUrl: string | null;
  appId?: string;
  clientId?: string;
  needsPrivateKey?: boolean;
  needsWebhookSecret?: boolean;
};
export type GitHubReplies = [
  Matches<Status, Reply<"status">>,
  Matches<{ authorizationUrl?: string; installationUrl?: string }, Reply<"connect">>,
  Matches<App, Reply<"settings">>,
  Matches<{ configured?: boolean; redirect?: string }, Reply<"configure">>,
  Matches<{ rotated: true }, Reply<"rotate">>,
];

const installationUrl = "https://github.com/apps/paws/installations/new";
const response = {
  status: {
    status: "needs_access",
    canManage: true,
    requiresSignIn: false,
    installationUrl,
    repositoryCount: 1,
    withoutAccess: [{ repository: "acme/repo", missingPermissions: ["contents"] }],
    lastDelivery: { event: "push", receivedAt: 100 },
  },
  connect: { authorizationUrl: "https://github.com/login/oauth/authorize" },
  settings: {
    configured: true,
    needsPrivateKey: false,
    needsWebhookSecret: false,
    appId: "12",
    clientId: "app",
    canManage: true,
    webhookUrl: "https://paws.test/webhooks/github",
    permissions: { contents: "read" },
    events: ["push"],
    sources: { appId: { source: "settings" } },
  },
  configure: { redirect: "https://github.com/login/oauth/authorize" },
  rotate: { rotated: true },
} satisfies { [Name in keyof typeof routes]: Reply<Name> };

for (const name of Object.keys(response) as (keyof typeof routes)[]) {
  test(`GitHub ${name} retains dashboard fields and omits credentials`, async () => {
    const body = response[name];
    const result = send(routes[name], 200, {
      ...body,
      privateKeyPem: "fake",
      webhookSecret: "fake",
      clientSecret: "fake",
    });
    expect(await result.json()).toEqual(body);
    const denial = { error: "Sign in again to connect GitHub.", code: "reauth_required" };
    expect(await send(routes[name], 403, denial).json()).toEqual(denial);
  });
}
