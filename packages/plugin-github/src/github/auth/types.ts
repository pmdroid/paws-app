import type { GitHubClient } from "../types";

export type TokenPurpose = "push" | "pr" | "merge" | "ci_rerun" | "ci_read" | "agent_read";

export type TokenSignIn = Readonly<{ token: string; expiresAt: number }>;

export type GitHubAuthMode = "app" | "token";

/* Invariant: Supplies a token for one push, pull request, or merge. Implementations must not
 * store the token or copy it into an agent environment.
 */
export interface GitHubTokenProvider {
  readonly mode: GitHubAuthMode;
  tokenFor(purpose: TokenPurpose, signal?: AbortSignal): Promise<string>;
  /* Why: A binding that signs in through a provider doesn't know the app itself. */
  appId?(): Promise<string>;
}

export type AppCredentialInput = {
  tokenProvider?: undefined;
  appId: string;
  installationId: string;
  privateKeyPem: string;
  client: GitHubClient;
  now?: Date;
};

export type ProviderCredentialInput = {
  tokenProvider: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  client?: GitHubClient;
  now?: Date;
};

export type GitHubCredentialInput = AppCredentialInput | ProviderCredentialInput;
