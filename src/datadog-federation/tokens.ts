import { signCallerIdentity, type AwsSessions } from "../aws-connection";
import { DatadogApiError, type DatadogRestApi, type DatadogToken } from "./api";
import { DatadogFederationError, type DatadogFederationConfig } from "./config";

export type DatadogTokenKey = { workspaceId: string; connectionId: string; revision: number };

export type DatadogTokens = {
  use<T>(
    key: DatadogTokenKey,
    config: DatadogFederationConfig,
    work: (accessToken: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  forget(connectionId: string): void;
};

export type FederationFailure =
  | "role"
  | "no_mapping"
  | "wrong_organization"
  | "personal_account"
  | "wrong_identity"
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "unavailable";

export class DatadogFederationAccessError extends DatadogFederationError {
  override name = "DatadogFederationAccessError";
  constructor(
    readonly failure: FederationFailure,
    message: string,
  ) {
    super(message);
  }
}

const RENEW_BEFORE_MS = 60_000;

const refused = (failure: FederationFailure, message: string) =>
  new DatadogFederationAccessError(failure, message);

export function classifyDatadog(error: unknown): DatadogFederationAccessError {
  if (error instanceof DatadogFederationAccessError) return error;
  const status = error instanceof DatadogApiError ? error.status : 0;
  if (status === 401)
    return refused(
      "unauthorized",
      "Datadog refused the short-lived token. Paws will mint a new one.",
    );
  if (status === 403)
    return refused("forbidden", "Datadog denied the read. Give the service account Monitors Read.");
  if (status === 429)
    return refused("rate_limited", "Datadog is limiting requests. Try again in a minute.");
  return refused("unavailable", "Paws could not reach Datadog's REST API.");
}

export function openDatadogTokens(options: {
  sessions: AwsSessions;
  api: DatadogRestApi;
  now?: () => number;
}): DatadogTokens {
  const { sessions, api } = options;
  const now = options.now ?? Date.now;
  const held = new Map<string, { connectionId: string; token: DatadogToken }>();
  const cacheKey = (key: DatadogTokenKey, config: DatadogFederationConfig) =>
    JSON.stringify([key.workspaceId, key.connectionId, key.revision, config]);

  async function mint(
    key: DatadogTokenKey,
    config: DatadogFederationConfig,
    signal?: AbortSignal,
  ): Promise<DatadogToken> {
    const role = { ...config.role, logGroups: [], namespaces: [] };
    const watch = signal === undefined ? {} : { signal };
    const issued = await sessions.use(
      key,
      role,
      async (session) => {
        const proof = signCallerIdentity({
          region: session.region,
          credentials: session.credentials,
          headers: { "x-ddog-org-id": config.orgUuid },
          now: now(),
        });
        return api.exchange({ site: config.site, proof, ...watch }).catch((error: unknown) => {
          if (signal?.aborted) throw error;
          const status = error instanceof DatadogApiError ? error.status : 0;
          if (status === 401 || status === 403)
            throw refused(
              "no_mapping",
              "Datadog has no identity mapping for this role in the organization, or the AWS account isn't in Datadog's AWS integration.",
            );
          throw classifyDatadog(error);
        });
      },
      signal,
    );
    if (issued.expiresAt <= now() + RENEW_BEFORE_MS)
      throw refused("unavailable", "Datadog returned a token that has already expired.");
    const identity = await api
      .currentUser({ site: config.site, accessToken: issued.accessToken, ...watch })
      .catch((error: unknown) => {
        if (signal?.aborted) throw error;
        throw classifyDatadog(error);
      });
    if (identity.orgId !== config.orgUuid)
      throw refused("wrong_organization", "Datadog issued the token for another organization.");
    if (!identity.serviceAccount)
      throw refused(
        "personal_account",
        "The identity mapping points at a person, not a service account. Paws never reads through a person's account; map the role to the approved service account.",
      );
    if (
      identity.disabled ||
      (identity.id !== config.serviceAccount && identity.email !== config.serviceAccount)
    )
      throw refused(
        "wrong_identity",
        "The identity mapping points at a different service account than the approved one.",
      );
    return issued;
  }

  async function token(
    key: DatadogTokenKey,
    config: DatadogFederationConfig,
    signal?: AbortSignal,
  ) {
    const id = cacheKey(key, config);
    const cached = held.get(id)?.token;
    if (cached !== undefined && cached.expiresAt - RENEW_BEFORE_MS > now()) return cached;
    held.delete(id);
    const minted = await mint(key, config, signal);
    held.set(id, { connectionId: key.connectionId, token: minted });
    return minted;
  }

  const expired = (error: unknown) => error instanceof DatadogApiError && error.status === 401;

  return {
    async use(key, config, work, signal) {
      try {
        return await work((await token(key, config, signal)).accessToken);
      } catch (error) {
        if (!expired(error) || signal?.aborted) throw error;
      }
      held.delete(cacheKey(key, config));
      try {
        return await work((await token(key, config, signal)).accessToken);
      } catch (error) {
        held.delete(cacheKey(key, config));
        throw error;
      }
    },

    forget(connectionId) {
      for (const [id, entry] of held) if (entry.connectionId === connectionId) held.delete(id);
      sessions.forget(connectionId);
    },
  };
}
