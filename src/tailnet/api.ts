export const TAILSCALE_API_URL = "https://api.tailscale.com";
export const PAWS_RUNNER_TAG = "tag:paws-runner";

const TOKEN_SKEW_MS = 60_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export type TailscaleFetch = (input: string, init: RequestInit) => Promise<Response>;

export type TailscaleDevice = {
  id: string;
  hostname: string;
  name: string;
  tags: string[];
};

export type TailscaleAuthKey = { id: string; key: string; expires: string | null };

export type TailscaleCreateKey = {
  tags: string[];
  expirySeconds: number;
  description: string;
  preauthorized: boolean;
  ephemeral: boolean;
  reusable: boolean;
};

export type TailscaleApi = {
  scopes(signal?: AbortSignal): Promise<string[] | null>;
  createAuthKey(key: TailscaleCreateKey, signal?: AbortSignal): Promise<TailscaleAuthKey>;
  deleteAuthKey(id: string, signal?: AbortSignal): Promise<void>;
  listDevices(signal?: AbortSignal): Promise<TailscaleDevice[]>;
  deleteDevice(id: string, signal?: AbortSignal): Promise<void>;
  policyFile(signal?: AbortSignal): Promise<unknown>;
  dnsPreferences(signal?: AbortSignal): Promise<{ magicDNS: boolean }>;
};

export type TailscaleApiOptions = {
  clientSecret: string;
  fetch?: TailscaleFetch;
  baseUrl?: string;
  now?: () => number;
};

/* Security: Messages never carry a response body. Tailscale answers a key request with the key,
 * and an error page could echo the request.
 */
export class TailscaleApiError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "TailscaleApiError";
  }
}

export function isTailscaleApiError(error: unknown): error is TailscaleApiError {
  return error instanceof TailscaleApiError;
}

const CLIENT_SECRET = /^tskey-client-([A-Za-z0-9]+)-[A-Za-z0-9]+$/;
const AUTH_KEY = /^tskey-[A-Za-z0-9_-]{8,240}$/;

export type TailscaleCredentialKind = "auth-key" | "oauth-client" | "unknown";

export function tailscaleCredentialKind(value: string | null): TailscaleCredentialKind | null {
  if (value === null) return null;
  if (CLIENT_SECRET.test(value)) return "oauth-client";
  if (AUTH_KEY.test(value)) return "auth-key";
  return "unknown";
}

/* Why: Tailscale embeds the client ID in the secret (tskey-client-<id>-…), the same way `tailscale up`
 * reads it, so an admin pastes one value.
 */
export function tailscaleClientId(clientSecret: string): string | null {
  return CLIENT_SECRET.exec(clientSecret)?.[1] ?? null;
}

export function createTailscaleApi(options: TailscaleApiOptions): TailscaleApi {
  const clientId = tailscaleClientId(options.clientSecret);
  if (clientId === null)
    throw new TailscaleApiError(
      "token",
      null,
      "The saved value is not a Tailscale OAuth client secret.",
    );
  const request = options.fetch ?? ((input, init) => fetch(input, init));
  const base = (options.baseUrl ?? TAILSCALE_API_URL).replace(/\/$/, "");
  const now = options.now ?? Date.now;
  type Token = { value: string; until: number; scopes: string[] | null };
  let token: Token | null = null;
  let pending: Promise<Token> | null = null;

  async function send(operation: string, path: string, init: RequestInit): Promise<Response> {
    try {
      return await request(`${base}${path}`, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new TailscaleApiError(
        operation,
        null,
        `Could not reach the Tailscale API (${operation}).`,
      );
    }
  }

  async function readBody(operation: string, response: Response): Promise<unknown> {
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES)
      throw new TailscaleApiError(
        operation,
        response.status,
        `Tailscale's ${operation} answer is too large.`,
      );
    try {
      return text.length === 0 ? null : (JSON.parse(text) as unknown);
    } catch {
      throw new TailscaleApiError(
        operation,
        response.status,
        `Tailscale's ${operation} answer is not JSON.`,
      );
    }
  }

  async function signIn(signal?: AbortSignal): Promise<Token> {
    const body = new URLSearchParams({
      client_id: clientId!,
      client_secret: options.clientSecret,
      grant_type: "client_credentials",
    });
    const response = await send("token", "/api/v2/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new TailscaleApiError(
        "token",
        response.status,
        response.status === 400 || response.status === 401
          ? "Tailscale refused the OAuth client: it is deleted or the secret is wrong."
          : `Tailscale's sign-in answered HTTP ${response.status}.`,
      );
    }
    const answer = (await readBody("token", response)) as Record<string, unknown> | null;
    const value = answer?.access_token;
    if (typeof value !== "string" || value.length === 0)
      throw new TailscaleApiError(
        "token",
        response.status,
        "Tailscale's sign-in gave no access token.",
      );
    const seconds = typeof answer?.expires_in === "number" ? answer.expires_in : 3600;
    const scope =
      typeof answer?.scope === "string" ? answer.scope.split(/\s+/).filter(Boolean) : null;
    return { value, until: now() + seconds * 1000 - TOKEN_SKEW_MS, scopes: scope };
  }

  async function access(signal?: AbortSignal): Promise<Token> {
    if (token !== null && token.until > now()) return token;
    pending ??= signIn(signal).finally(() => (pending = null));
    const fresh = await pending;
    token = fresh;
    return fresh;
  }

  async function call(
    operation: string,
    method: string,
    path: string,
    signal: AbortSignal | undefined,
    body?: unknown,
    accept = "application/json",
  ): Promise<unknown> {
    const { value } = await access(signal);
    const response = await send(operation, path, {
      method,
      headers: {
        authorization: `Bearer ${value}`,
        accept,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    if (response.status === 401) token = null;
    if (!response.ok) {
      await response.body?.cancel();
      throw new TailscaleApiError(
        operation,
        response.status,
        statusMessage(operation, response.status),
      );
    }
    return readBody(operation, response);
  }

  return {
    async scopes(signal) {
      return (await access(signal)).scopes;
    },

    async createAuthKey(key, signal) {
      const answer = (await call("create key", "POST", "/api/v2/tailnet/-/keys", signal, {
        capabilities: {
          devices: {
            create: {
              reusable: key.reusable,
              ephemeral: key.ephemeral,
              preauthorized: key.preauthorized,
              tags: key.tags,
            },
          },
        },
        expirySeconds: key.expirySeconds,
        description: key.description,
      })) as Record<string, unknown> | null;
      if (typeof answer?.id !== "string" || typeof answer.key !== "string")
        throw new TailscaleApiError("create key", 200, "Tailscale's answer has no auth key.");
      return {
        id: answer.id,
        key: answer.key,
        expires: typeof answer.expires === "string" ? answer.expires : null,
      };
    },

    async deleteAuthKey(id, signal) {
      await call(
        "delete key",
        "DELETE",
        `/api/v2/tailnet/-/keys/${encodeURIComponent(id)}`,
        signal,
      );
    },

    async listDevices(signal) {
      const answer = (await call("list devices", "GET", "/api/v2/tailnet/-/devices", signal)) as {
        devices?: unknown;
      } | null;
      if (!Array.isArray(answer?.devices))
        throw new TailscaleApiError("list devices", 200, "Tailscale's answer has no device list.");
      return answer.devices.flatMap((device: Record<string, unknown>) =>
        typeof device?.id === "string"
          ? [
              {
                id: device.id,
                hostname: typeof device.hostname === "string" ? device.hostname : "",
                name: typeof device.name === "string" ? device.name : "",
                tags: Array.isArray(device.tags)
                  ? device.tags.filter((tag): tag is string => typeof tag === "string")
                  : [],
              },
            ]
          : [],
      );
    },

    async deleteDevice(id, signal) {
      await call("delete device", "DELETE", `/api/v2/device/${encodeURIComponent(id)}`, signal);
    },

    async policyFile(signal) {
      return call("read policy", "GET", "/api/v2/tailnet/-/acl", signal);
    },

    async dnsPreferences(signal) {
      const answer = (await call(
        "read DNS",
        "GET",
        "/api/v2/tailnet/-/dns/preferences",
        signal,
      )) as {
        magicDNS?: unknown;
      } | null;
      return { magicDNS: answer?.magicDNS === true };
    },
  };
}

function statusMessage(operation: string, status: number): string {
  if (status === 401) return `Tailscale refused the OAuth client's token (${operation}).`;
  if (status === 403) return `The OAuth client lacks the scope or tag for this (${operation}).`;
  if (status === 404) return `Tailscale has no such item (${operation}).`;
  return `Tailscale answered HTTP ${status} (${operation}).`;
}
