import type { AwsApi, AwsSessionCredentials } from "./api";
import { AwsConnectionError, roleName, type AwsConnectionConfig } from "./config";

export type AwsSession = { region: string; credentials: AwsSessionCredentials };

export class AwsAccessError extends AwsConnectionError {
  override name = "AwsAccessError";
}

export type AwsSessionKey = { workspaceId: string; connectionId: string; revision: number };

export type AwsSessions = {
  /** Runs work with a verified session; renews once if AWS reports the session expired. */
  use<T>(
    key: AwsSessionKey,
    config: AwsConnectionConfig,
    work: (session: AwsSession) => Promise<T>,
    signal?: AbortSignal,
    fresh?: boolean,
  ): Promise<T>;
  forget(connectionId: string): void;
};

export const SESSION_SECONDS = 900;
const RENEW_BEFORE_MS = 60_000;
const EXPIRED = new Set(["ExpiredToken", "ExpiredTokenException", "RequestExpired"]);

const expired = (error: unknown) => error instanceof Error && EXPIRED.has(error.name);

export function openAwsSessions(options: { api: AwsApi; now?: () => number }): AwsSessions {
  const { api } = options;
  const now = options.now ?? Date.now;
  // Only verified sessions are cached, keyed by connection, revision and config, so a
  // changed connection never reuses another's credentials and no caller shares an
  // in-flight AssumeRole bound to someone else's signal.
  const held = new Map<string, { connectionId: string; session: AwsSession }>();
  const cacheKey = (key: AwsSessionKey, config: AwsConnectionConfig) =>
    JSON.stringify([key.workspaceId, key.connectionId, key.revision, config]);

  async function assume(key: AwsSessionKey, config: AwsConnectionConfig, signal?: AbortSignal) {
    const sessionName = `paws-${key.connectionId}`.slice(0, 64);
    const watch = signal === undefined ? {} : { signal };
    const credentials = await api
      .assumeRole({
        region: config.region,
        roleArn: config.roleArn,
        externalId: config.externalId,
        sessionName,
        durationSeconds: SESSION_SECONDS,
        ...watch,
      })
      .catch((error: unknown) => {
        if (signal?.aborted) throw error;
        throw new AwsAccessError(
          "Paws could not assume the role. Check its trust policy and external ID.",
        );
      });
    if (credentials.expiresAt <= now() + RENEW_BEFORE_MS)
      throw new AwsAccessError("AWS returned a session that has already expired.");
    const identity = await api
      .callerIdentity({ region: config.region, credentials, ...watch })
      .catch((error: unknown) => {
        if (signal?.aborted) throw error;
        throw new AwsAccessError("Paws could not confirm the role's identity.");
      });
    const arn = `arn:aws:sts::${config.accountId}:assumed-role/${roleName(config.roleArn)}/${sessionName}`;
    if (identity.account !== config.accountId || identity.arn !== arn)
      throw new AwsAccessError("The role answered as another account or role.");
    return { region: config.region, credentials };
  }

  async function session(key: AwsSessionKey, config: AwsConnectionConfig, signal?: AbortSignal) {
    const id = cacheKey(key, config);
    const cached = held.get(id)?.session;
    if (cached !== undefined && cached.credentials.expiresAt - RENEW_BEFORE_MS > now())
      return cached;
    held.delete(id);
    const opened = await assume(key, config, signal);
    held.set(id, { connectionId: key.connectionId, session: opened });
    return opened;
  }

  return {
    async use(key, config, work, signal, fresh) {
      if (fresh === true) held.delete(cacheKey(key, config));
      try {
        return await work(await session(key, config, signal));
      } catch (error) {
        if (!expired(error) || signal?.aborted) throw error;
      }
      held.delete(cacheKey(key, config));
      try {
        return await work(await session(key, config, signal));
      } catch (error) {
        if (!expired(error)) throw error;
        held.delete(cacheKey(key, config));
        throw new AwsAccessError("The role's session expired again after renewal.");
      }
    },

    forget(connectionId) {
      for (const [id, entry] of held) if (entry.connectionId === connectionId) held.delete(id);
    },
  };
}
