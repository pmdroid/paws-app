import {
  LINEAR_ACTOR,
  LINEAR_APP_SCOPES,
  LinearHttpError,
  LinearReconnectError,
  type EnvSource,
  type FetchLike,
  type LinearAuth,
  type StoredLinearToken,
} from "../../packages/plugin-linear/src/linear";
import { refreshLinearToken } from "./engine";
import {
  clearCredentialRefreshSteps,
  CredentialUnusableError,
  importCredentialFile,
  readCredentialSteps,
  refreshCredential,
  writeCredentialSteps,
} from "../credentials";
import { type Db, type Q, type Steps } from "../db";

const REFRESH_SKEW_MS = 60_000;
const BOOTSTRAP_LIFETIME_MS = 23 * 60 * 60 * 1000;

export type LinearEnv = {
  clientId: string | null;
  clientSecret: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  /* Invariant: `linear.webhooks`. Off unless `PAWS_WEBHOOKS` is `1` or `true`. */
  webhooks: boolean;
  teamId: string | null;
  appUserId: string | null;
};

export function webhookChecksNeeded(source: EnvSource = process.env): boolean {
  return readLinearEnv(source).webhooks;
}

export function readLinearEnv(source: EnvSource): LinearEnv {
  return {
    clientId: optional(source, "LINEAR_CLIENT_ID"),
    clientSecret: optional(source, "LINEAR_CLIENT_SECRET"),
    accessToken: optional(source, "LINEAR_ACCESS_TOKEN"),
    refreshToken: optional(source, "LINEAR_REFRESH_TOKEN"),
    webhooks: flag(source, "PAWS_WEBHOOKS"),
    teamId: optional(source, "LINEAR_TEAM_ID") ?? optional(source, "LINEAR_TEAM"),
    appUserId: optional(source, "LINEAR_APP_USER_ID"),
  };
}

export type LinearClientRead = () => Promise<{
  clientId: string | null;
  clientSecret: string | null;
}>;

export async function createLinearAuth(options: {
  db: Db;
  secretsDir: string;
  clientId: string | null;
  clientSecret: string | null;
  client?: LinearClientRead;
  bootstrapAccessToken?: string | null;
  bootstrapRefreshToken?: string | null;
  isAuthorized?: () => Promise<boolean>;
  onReconnect?: (error: Error) => void;
  fetch?: FetchLike;
  now?: () => number;
}): Promise<LinearAuth> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const { db, secretsDir } = options;
  const store = db;
  const readToken = () => readStoredToken(store, secretsDir);
  const accessToken = options.bootstrapAccessToken ?? null;
  if (accessToken !== null)
    await writeStoredToken(
      store,
      secretsDir,
      {
        accessToken,
        refreshToken: options.bootstrapRefreshToken ?? null,
        expiresAtMs: options.bootstrapRefreshToken ? 0 : now() + BOOTSTRAP_LIFETIME_MS,
        scope: LINEAR_APP_SCOPES,
        actor: LINEAR_ACTOR,
      },
      true,
    );
  const assertAuthorized = async () => {
    if ((await options.isAuthorized?.()) === false)
      throw new Error("Linear app access was revoked. Reconnect Linear in Paws.");
  };
  let pending: Promise<string> | null = null;
  let held: StoredLinearToken | null = null;
  const fresh = (token: StoredLinearToken | null) =>
    token !== null && token.expiresAtMs - REFRESH_SKEW_MS > now();

  async function refresh(): Promise<string> {
    await assertAuthorized();
    if (pending !== null) return pending;
    pending = refreshOnce().finally(() => {
      pending = null;
    });
    return pending;
  }

  function reconnectError(message: string, cause?: unknown): LinearReconnectError {
    const error = new LinearReconnectError(message, { cause });
    options.onReconnect?.(error);
    return error;
  }

  async function refreshOnce(): Promise<string> {
    await assertAuthorized();
    if ((await readToken())?.refreshToken == null) {
      throw reconnectError("Linear access token expired and no refresh token is stored");
    }
    const rotate = async (
      token: StoredLinearToken,
      signal: AbortSignal,
    ): Promise<StoredLinearToken> => {
      await assertAuthorized();
      const { clientId, clientSecret } = (await options.client?.()) ?? options;
      const saved = await refreshLinearToken({
        refreshToken: token.refreshToken!,
        clientId,
        clientSecret,
        fetch: (url, init) => fetchImpl(url, { ...init, signal }),
        now: now(),
      });
      if (saved.refreshToken === null)
        throw new Error("Linear refresh response has no refresh token");
      return saved;
    };
    const saved = await refreshCredential({
      db,
      identity: "linear",
      read: (q) => readStoredTokenSteps(q, secretsDir),
      write: (q, token) => writeStoredTokenSteps(q, secretsDir, token),
      refresh: rotate,
    }).catch((error: unknown) => {
      const refusal = refreshRefusal(error);
      if (!refusal) throw error;
      throw reconnectError(
        refusal instanceof LinearHttpError
          ? `Integration token refresh failed (HTTP ${refusal.status}). Reconnect Linear in Paws.`
          : refusal.message,
        error,
      );
    });
    await assertAuthorized();
    held = saved;
    return saved.accessToken;
  }

  return {
    assertAuthorized,
    async hasToken() {
      return (await readToken()) !== null;
    },
    async ensureFresh() {
      if (fresh(held)) return held!.accessToken;
      await assertAuthorized();
      const current = await readToken();
      if (current === null) throw new Error("Linear OAuth token is not configured");
      if (fresh(current)) {
        held = current;
        return current.accessToken;
      }
      if (current.refreshToken === null) {
        if (current.expiresAtMs > now()) return current.accessToken;
        throw reconnectError("Linear access token expired and no refresh token is stored");
      }
      return refresh();
    },
    async forceRefresh() {
      const stale = held;
      held = null;
      const current = await readToken();
      if (stale !== null && fresh(current) && current!.accessToken !== stale.accessToken) {
        held = current;
        return current!.accessToken;
      }
      return refresh();
    },
  };
}

function refreshRefusal(error: unknown): CredentialUnusableError | LinearHttpError | null {
  for (let current = error; current instanceof Error; current = current.cause)
    if (
      current instanceof CredentialUnusableError ||
      (current instanceof LinearHttpError && (current.status === 400 || current.status === 401))
    )
      return current;
  return null;
}

export function* clearLinearRefreshSteps(q: Q): Steps<void> {
  yield* clearCredentialRefreshSteps(q, "linear");
}

export function* readStoredTokenSteps(q: Q, secretsDir: string): Steps<StoredLinearToken | null> {
  const text = yield* readCredentialSteps(q, secretsDir, "linear");
  return text === null ? null : parseToken(text);
}

export function readStoredToken(store: Db, secretsDir: string): Promise<StoredLinearToken | null> {
  return store.run((q) => readStoredTokenSteps(q, secretsDir));
}

export function writeStoredTokenSteps(
  q: Q,
  secretsDir: string,
  token: StoredLinearToken,
  onlyIfMissing = false,
): Steps<boolean> {
  return writeCredentialSteps(q, secretsDir, "linear", JSON.stringify(token), { onlyIfMissing });
}

export function writeStoredToken(
  store: Db,
  secretsDir: string,
  token: StoredLinearToken,
  onlyIfMissing = false,
): Promise<boolean> {
  return store.run((q) => writeStoredTokenSteps(q, secretsDir, token, onlyIfMissing));
}

export function importLinearTokenFile(
  store: Db,
  secretsDir: string,
  path: string,
  now = Date.now(),
): Promise<boolean> {
  return importCredentialFile(store, secretsDir, "linear", path, (text) => {
    let token: StoredLinearToken;
    try {
      token = parseToken(text);
    } catch {
      return text;
    }
    if (token.refreshToken === null && token.expiresAtMs === 0)
      token.expiresAtMs = now + BOOTSTRAP_LIFETIME_MS;
    return JSON.stringify(token);
  });
}

function parseToken(text: string): StoredLinearToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Stored Linear token is unreadable");
  }
  if (!isRecord(parsed)) throw new Error("Stored Linear token is unreadable");
  const accessToken = parsed["accessToken"];
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("Stored Linear token is unreadable");
  }
  const refreshToken = parsed["refreshToken"];
  const expiresAtMs = parsed["expiresAtMs"];
  const scope = parsed["scope"];
  return {
    accessToken,
    refreshToken: typeof refreshToken === "string" && refreshToken.length > 0 ? refreshToken : null,
    expiresAtMs: typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) ? expiresAtMs : 0,
    scope: typeof scope === "string" ? scope : null,
    actor: LINEAR_ACTOR,
  };
}

function optional(source: EnvSource, key: string): string | null {
  const value = source[key];
  if (value === undefined || value.length === 0) return null;
  return value;
}

function flag(source: EnvSource, key: string): boolean {
  const value = source[key];
  return value === "1" || value === "true";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
