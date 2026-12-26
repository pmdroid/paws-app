import { GitHubTokenError } from "../../../../../src/plugins/bundled-host";
import { createGitHubApp, mintInstallationToken, type TokenAccess } from "../token";
import { type GitHubClient } from "../types";
import type { GitHubTokenProvider, TokenPurpose, TokenSignIn } from "./types";

export type AppTokenProviderOptions = {
  access?: "read" | "write";
  client: GitHubClient;
  appId: string;
  installationId: string;
  privateKeyPem: string;
  owner: string;
  repo: string;
  now?: () => Date;
};

function ownAccess(purpose: TokenPurpose): TokenAccess | undefined {
  if (purpose === "ci_rerun") return "actions_write";
  if (purpose === "ci_read") return "actions_read";
  if (purpose === "agent_read") return "agent_read";
  return undefined;
}

export function createAppTokenProvider(
  options: AppTokenProviderOptions,
): GitHubTokenProvider & { signIn(purpose: TokenPurpose): Promise<TokenSignIn> } {
  const app = createGitHubApp({
    client: options.client,
    appId: options.appId,
    privateKeyPem: options.privateKeyPem,
    ...(options.now ? { now: options.now } : {}),
  });
  const repository = `${options.owner}/${options.repo}`;
  const signIn = (purpose: TokenPurpose) => {
    const access = ownAccess(purpose) ?? options.access;
    return app.mintInstallationToken({
      installationId: options.installationId,
      repository,
      ...(access ? { access } : {}),
    });
  };
  return {
    mode: "app",
    signIn,
    tokenFor: async (purpose) => (await signIn(purpose)).token,
  };
}

export async function acquireOperationToken(
  input: {
    tokenProvider?: GitHubTokenProvider | undefined;
    client?: GitHubClient | undefined;
    appId?: string | undefined;
    installationId?: string | undefined;
    privateKeyPem?: string | undefined;
    owner: string;
    repo: string;
    now?: Date | undefined;
  },
  purpose: TokenPurpose,
): Promise<string> {
  if (input.tokenProvider) return input.tokenProvider.tokenFor(purpose);
  if (
    input.client === undefined ||
    input.appId === undefined ||
    input.installationId === undefined ||
    input.privateKeyPem === undefined
  ) {
    throw new GitHubTokenError("GitHub App credentials are required");
  }
  const minted = await mintInstallationToken({
    client: input.client,
    appId: input.appId,
    installationId: input.installationId,
    privateKeyPem: input.privateKeyPem,
    owner: input.owner,
    repo: input.repo,
    access: ownAccess(purpose),
    ...(input.now ? { now: input.now } : {}),
  });
  return minted.token;
}
