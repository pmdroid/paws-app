import { signCallerIdentity, type AwsSessions } from "../aws-connection";
import { DatadogApiError, type DatadogRestApi, type DatadogToken } from "./api";
import { DatadogFederationError, type DatadogFederationConfig } from "./config";

export type DatadogTokenKey = { workspaceId: string; connectionId: string; revision: number };

export type FederationFailure =
  | "no_mapping"
  | "wrong_organization"
  | "personal_account"
  | "wrong_identity"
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

function classifyDatadog(error: unknown): DatadogFederationAccessError {
  if (error instanceof DatadogFederationAccessError) return error;
  const status = error instanceof DatadogApiError ? ` (${error.status})` : "";
  return refused("unavailable", `Paws could not get a Datadog token${status}.`);
}

export type DatadogTokens = ReturnType<typeof openDatadogTokens>;

export function openDatadogTokens(options: {
  sessions: AwsSessions;
  api: DatadogRestApi;
  now?: () => number;
}) {
  const { sessions, api } = options;
  const now = options.now ?? Date.now;
  const held = new Map<string, { connectionId: string; token: DatadogToken }>();
  // Bumped by forget(): a token minted across a disconnect is neither cached nor used.
  const disconnects = new Map<string, number>();
  const cacheKey = (key: DatadogTokenKey, config: DatadogFederationConfig) =>
    JSON.stringify([key.workspaceId, key.connectionId, key.revision, config]);

  async function mint(key: DatadogTokenKey, config: DatadogFederationConfig) {
    const role = { ...config.role, logGroups: [], namespaces: [] };
    const issued = await sessions.use(key, role, async (session) => {
      const proof = signCallerIdentity({
        region: session.region,
        credentials: session.credentials,
        headers: { "x-ddog-org-id": config.orgUuid },
        now: now(),
      });
      return api.exchange({ site: config.site, proof }).catch((error: unknown) => {
        const status = error instanceof DatadogApiError ? error.status : 0;
        if (status === 401 || status === 403)
          throw refused(
            "no_mapping",
            "Datadog has no identity mapping for this role in the organization, or the AWS account isn't in Datadog's AWS integration.",
          );
        throw classifyDatadog(error);
      });
    });
    const identity = await api
      .currentUser({ site: config.site, accessToken: issued.accessToken })
      .catch((error: unknown) => {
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
    // Checked after verification, so a token that expired while Paws verified it is never used.
    if (issued.expiresAt <= now() + RENEW_BEFORE_MS)
      throw refused("unavailable", "Datadog returned a token that has already expired.");
    return issued;
  }

  async function token(key: DatadogTokenKey, config: DatadogFederationConfig) {
    const id = cacheKey(key, config);
    const cached = held.get(id)?.token;
    if (cached !== undefined && cached.expiresAt - RENEW_BEFORE_MS > now()) return cached;
    held.delete(id);
    const before = disconnects.get(key.connectionId) ?? 0;
    const minted = await mint(key, config);
    if ((disconnects.get(key.connectionId) ?? 0) !== before)
      throw refused("unavailable", "The Datadog connection was disconnected.");
    held.set(id, { connectionId: key.connectionId, token: minted });
    return minted;
  }

  return {
    /** Runs one Datadog REST call with a verified short-lived token for this tenant and role. */
    async use<T>(
      key: DatadogTokenKey,
      config: DatadogFederationConfig,
      work: (accessToken: string) => Promise<T>,
    ): Promise<T> {
      try {
        return await work((await token(key, config)).accessToken);
      } catch (error) {
        // A token Datadog refuses is dropped, never retried here: the next read is a new,
        // separately authorized call that mints a fresh one.
        if (error instanceof DatadogApiError && error.status === 401)
          held.delete(cacheKey(key, config));
        throw error;
      }
    },

    forget(connectionId: string) {
      disconnects.set(connectionId, (disconnects.get(connectionId) ?? 0) + 1);
      for (const [id, entry] of held) if (entry.connectionId === connectionId) held.delete(id);
      sessions.forget(connectionId);
    },
  };
}
