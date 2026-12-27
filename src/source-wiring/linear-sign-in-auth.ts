import type { EnvSource } from "../config";
import type { Db } from "../db";
import { installState, type IssueSourceSecrets } from "../issue-sources";
import {
  createLinearInstallAuth,
  linearClientSettings,
  linearNeedsReconnect,
  linearSignInInstallSteps,
  type FetchLike,
  type LinearAuth,
  type LinearClientRead,
} from "../linear";

/* Security: Every Linear call Paws makes outside the plugin uses the token and the refresh lock of the install that holds the sign-in, so no two stores spend a refresh token Linear rotates. */
export function createLinearSignInAuth(input: {
  db: Db;
  secrets: IssueSourceSecrets;
  env: EnvSource;
  client?: LinearClientRead;
  fetch?: FetchLike;
  now: () => number;
  isAuthorized?: () => Promise<boolean>;
  onReconnect?: (error: Error) => void;
}): LinearAuth {
  let owner: { installId: string; config: unknown; auth: LinearAuth } | null = null;
  const current = async (): Promise<LinearAuth | null> => {
    const install = await input.db.run(linearSignInInstallSteps);
    if (install === null) return null;
    if (owner?.installId === install.id) {
      owner.config = install.config;
      return owner.auth;
    }
    const auth = createLinearInstallAuth({
      state: installState(input.db, install.id, { secrets: input.secrets, now: input.now }),
      now: input.now,
      client: () => linearClientSettings(owner!.config, input.env, input.client),
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
    owner = { installId: install.id, config: install.config, auth };
    return auth;
  };
  // Security: The install's auth knows neither a revoked app nor who asks for a reconnect, so both are checked here.
  const guarded = async <T>(use: (auth: LinearAuth) => Promise<T>): Promise<T> => {
    if ((await input.isAuthorized?.()) === false)
      throw new Error("Linear app access was revoked. Reconnect Linear in Paws.");
    const auth = await current();
    if (auth === null) throw new Error("Linear isn't connected.");
    try {
      return await use(auth);
    } catch (error) {
      if (error instanceof Error && linearNeedsReconnect(error)) input.onReconnect?.(error);
      throw error;
    }
  };
  return {
    hasToken: async () => (await (await current())?.hasToken()) ?? false,
    assertAuthorized: () => guarded(async (auth) => auth.assertAuthorized?.()),
    ensureFresh: () => guarded((auth) => auth.ensureFresh()),
    forceRefresh: () => guarded((auth) => auth.forceRefresh()),
  };
}
