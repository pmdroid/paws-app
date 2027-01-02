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

type OperationInput = {
  tokenProvider?: GitHubTokenProvider | undefined;
  client?: GitHubClient | undefined;
  appId?: string | undefined;
  installationId?: string | undefined;
  privateKeyPem?: string | undefined;
  owner: string;
  repo: string;
  now?: Date | undefined;
  signal?: AbortSignal;
};

/* Invariant: `appId` is the App that the token belongs to. A binding can leave its own one empty. */
export async function acquireOperationSignIn(
  input: OperationInput,
  purpose: TokenPurpose,
): Promise<{ token: string; appId?: string }> {
  const signedIn = await input.tokenProvider?.signIn?.(purpose, input.signal);
  if (signedIn) return { token: signedIn.token, appId: signedIn.appId };
  const token = await acquireOperationToken(input, purpose);
  return { token, ...(input.appId ? { appId: input.appId } : {}) };
}

export async function acquireOperationToken(
  input: OperationInput,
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
