import { GitHubTokenError } from "../../host-fault";
import { createGitHubApp, mintInstallationToken, type TokenAccess } from "../token";
import { type GitHubClient } from "../types";
import type { AppSignIn, GitHubTokenProvider, TokenPurpose } from "./types";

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
  if (purpose === "check_report") return "checks_write";
  return undefined;
}

export function createAppTokenProvider(options: AppTokenProviderOptions): GitHubTokenProvider & {
  signIn(purpose: TokenPurpose, signal?: AbortSignal): Promise<AppSignIn>;
} {
  const app = createGitHubApp({
    client: options.client,
    appId: options.appId,
    privateKeyPem: options.privateKeyPem,
    ...(options.now ? { now: options.now } : {}),
  });
  const repository = `${options.owner}/${options.repo}`;
  const signIn = async (purpose: TokenPurpose, signal?: AbortSignal) => {
    const access = ownAccess(purpose) ?? options.access;
    const minted = await app.mintInstallationToken({
      installationId: options.installationId,
      repository,
      signal,
      ...(access ? { access } : {}),
    });
    return { ...minted, appId: options.appId };
  };
  return {
    mode: "app",
    signIn,
    tokenFor: async (purpose, signal) => (await signIn(purpose, signal)).token,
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
    signal?: AbortSignal;
  },
  purpose: TokenPurpose,
): Promise<string> {
  if (input.tokenProvider) return input.tokenProvider.tokenFor(purpose, input.signal);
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
    signal: input.signal,
    ...(input.now ? { now: input.now } : {}),
  });
  return minted.token;
}
