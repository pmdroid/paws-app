import { LinearHttpError } from "./graphql";
import { isTransient } from "../core";
import {
  clearCredentialRefreshSteps,
  importCredentialFile,
  readCredentialSteps,
  rearmCredentialRefreshSteps,
  refreshCredential,
  writeCredentialSteps,
} from "../credentials";
import { type Db, type Q, type Steps } from "../db";

/** Scopes for an install that can be delegated and mentioned. */
export const LINEAR_APP_SCOPES = "read,write,app:assignable,app:mentionable";

/** OAuth actor for the Paws app user. Install with this, not a user actor. */
export const LINEAR_ACTOR = "app" as const;

const TOKEN_URL = "https://api.linear.app/oauth/token";
const AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const REFRESH_SKEW_MS = 60_000;
const BOOTSTRAP_LIFETIME_MS = 23 * 60 * 60 * 1000;

export type EnvSource = Record<string, string | undefined>;

export type LinearEnv = {
  clientId: string | null;
  clientSecret: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  /** `linear.webhooks`. Off unless `LINEAR_WEBHOOKS` is `1` or `true`. */
  webhooks: boolean;
  /** Team id or key. `LINEAR_TEAM_ID`, then `LINEAR_TEAM`. */
  teamId: string | null;
  /** App user id, used when a poll page has no `viewer`. */
  appUserId: string | null;
};

export type StoredLinearToken = {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  scope: string | null;
  actor: typeof LINEAR_ACTOR;
};

export type LinearAuth = {
  hasToken(): Promise<boolean>;
  assertAuthorized?(): Promise<void>;
  ensureFresh(): Promise<string>;
  forceRefresh(): Promise<string>;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Linear OAuth app settings this process expects:
 * actor=app, scopes read + write + app:assignable + app:mentionable.
 * Intake is polling. Webhooks are optional (`LINEAR_WEBHOOKS=true`).
 */

/** Doctor (QM-20) skips webhook and public URL checks while this is false. */
export function webhookChecksNeeded(source: EnvSource = process.env): boolean {
  return readLinearEnv(source).webhooks;
}
export function linearAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string;
  codeChallenge?: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes ?? LINEAR_APP_SCOPES);
  url.searchParams.set("actor", LINEAR_ACTOR);
  url.searchParams.set("state", input.state);
  url.searchParams.set("prompt", "consent");
  if (input.codeChallenge) {
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

export function readLinearEnv(source: EnvSource): LinearEnv {
  return {
    clientId: optional(source, "LINEAR_CLIENT_ID"),
    clientSecret: optional(source, "LINEAR_CLIENT_SECRET"),
    accessToken: optional(source, "LINEAR_ACCESS_TOKEN"),
    refreshToken: optional(source, "LINEAR_REFRESH_TOKEN"),
    webhooks: flag(source, "LINEAR_WEBHOOKS"),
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
  let unsaved: { from: StoredLinearToken; to: StoredLinearToken } | null = null;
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

  async function refreshOnce(): Promise<string> {
    await assertAuthorized();
    if ((await readToken())?.refreshToken == null) {
      throw new LinearReconnectError("Linear access token expired and no refresh token is stored");
    }
    let rotated = false;
    let refused: unknown = null;
    let transient: unknown = null;
    const rotate = async (
      token: StoredLinearToken,
      signal: AbortSignal,
    ): Promise<StoredLinearToken> => {
      rotated = true;
      try {
        await assertAuthorized();
        if (
          unsaved !== null &&
          unsaved.from.accessToken === token.accessToken &&
          unsaved.from.refreshToken === token.refreshToken
        )
          return unsaved.to;
        const { clientId, clientSecret } = (await options.client?.()) ?? options;
        const saved = await refreshLinearToken({
          refreshToken: token.refreshToken!,
          clientId,
          clientSecret,
          fetch: (url, init) => fetchImpl(url, { ...init, signal }),
          now: now(),
        });
        await assertAuthorized();
        if (saved.refreshToken === null)
          throw new Error("Linear refresh response has no refresh token");
        unsaved = { from: token, to: saved };
        return saved;
      } catch (error) {
        if (isTransient(error)) transient = error;
        else refused = error;
        throw error;
      }
    };
    let failed: unknown = null;
    const noted = <T>(work: Promise<T>) =>
      work.catch((error: unknown) => {
        failed ??= error;
        throw error;
      });
    const tracked: Db = {
      orm: db.orm,
      run: (body) => noted(db.run(body)),
      transaction: (body) => noted(db.transaction(body)),
    };
    const attempt = () =>
      refreshCredential({
        db: tracked,
        identity: "linear",
        read: (q) => readStoredTokenSteps(q, secretsDir),
        write: (q, token) => writeStoredTokenSteps(q, secretsDir, token),
        refresh: rotate,
      });
    const unrefreshable = () =>
      readToken().then(
        (token) => token?.refreshToken == null,
        (error: unknown) => !isTransient(error),
      );
    const saved = await attempt()
      .catch(async (error: unknown) => {
        const current = await readToken();
        if (rotated || current?.refreshToken == null) throw error;
        const refreshToken = current.refreshToken;
        await db.run((q) => rearmCredentialRefreshSteps(q, "linear", refreshToken));
        return attempt();
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (refused !== null || (await unrefreshable()))
          throw new LinearReconnectError(message, { cause: error });
        throw new Error(message, { cause: transient ?? failed ?? error });
      });
    unsaved = null;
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
        throw new LinearReconnectError(
          "Linear access token expired and no refresh token is stored",
        );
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

export class LinearReconnectError extends Error {}

export function linearNeedsReconnect(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause)
    if (current instanceof LinearReconnectError) return true;
  return false;
}

export function* clearLinearRefreshSteps(q: Q): Steps<void> {
  yield* clearCredentialRefreshSteps(q, "linear");
}

export async function exchangeLinearCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  fetch?: FetchLike;
  now?: number;
}): Promise<StoredLinearToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  if (input.codeVerifier) body.set("code_verifier", input.codeVerifier);
  return requestToken(body, input.fetch ?? fetch, input.now ?? Date.now());
}

export async function refreshLinearToken(input: {
  refreshToken: string;
  clientId: string | null;
  clientSecret: string | null;
  fetch?: FetchLike;
  now?: number;
}): Promise<StoredLinearToken> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
  });
  if (input.clientId !== null) body.set("client_id", input.clientId);
  if (input.clientSecret !== null) body.set("client_secret", input.clientSecret);
  return requestToken(body, input.fetch ?? fetch, input.now ?? Date.now());
}

async function requestToken(
  body: URLSearchParams,
  fetchImpl: FetchLike,
  now: number,
): Promise<StoredLinearToken> {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    throw new LinearHttpError(
      response.status,
      "",
      response.headers,
      Date.now(),
      `Linear token request failed (HTTP ${response.status})`,
    );
  }
  const json: unknown = await response.json();
  if (!isRecord(json)) throw new Error("Linear token response was not an object");
  const accessToken = json["access_token"];
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("Linear token response did not include an access token");
  }
  const refreshToken = json["refresh_token"];
  const expiresIn = json["expires_in"];
  const expiresAtMs =
    typeof expiresIn === "number" && Number.isFinite(expiresIn)
      ? now + expiresIn * 1000
      : now + 23 * 60 * 60 * 1000;
  return {
    accessToken,
    refreshToken: typeof refreshToken === "string" && refreshToken.length > 0 ? refreshToken : null,
    expiresAtMs,
    scope: readScope(json["scope"]),
    actor: LINEAR_ACTOR,
  };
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

function readScope(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join(",");
  }
  return null;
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
