import { sameName } from "./same-name";
import { LinearHttpError } from "./graphql";
export const LINEAR_APP_SCOPES = "read,write,app:assignable,app:mentionable";

export const LINEAR_ACTOR = "app" as const;

const TOKEN_URL = "https://api.linear.app/oauth/token";
const AUTHORIZE_URL = "https://linear.app/oauth/authorize";

export type EnvSource = Record<string, string | undefined>;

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

export function linearAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string;
  actor?: "app" | "user";
  codeChallenge?: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes ?? LINEAR_APP_SCOPES);
  url.searchParams.set("actor", input.actor ?? LINEAR_ACTOR);
  url.searchParams.set("state", input.state);
  url.searchParams.set("prompt", "consent");
  if (input.codeChallenge) {
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

export class LinearReconnectError extends Error {
  static override [Symbol.hasInstance] = sameName<LinearReconnectError>("LinearReconnectError");
  override name = "LinearReconnectError";
}

export function linearNeedsReconnect(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause)
    if (current instanceof LinearReconnectError) return true;
  return false;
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

/* Invariant: Shorter than the install's refresh lock, so a stalled refresh ends before another reader may spend the same token. */
const TOKEN_TIMEOUT_MS = 15_000;

async function requestToken(
  body: URLSearchParams,
  fetchImpl: FetchLike,
  now: number,
): Promise<StoredLinearToken> {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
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

function readScope(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join(",");
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
