import type { CallerIdentityProof } from "../aws-connection";
import { datadogApiOrigin, type DatadogSite } from "./config";

export type DatadogToken = { accessToken: string; expiresAt: number };

export type DatadogIdentity = {
  id: string;
  email: string;
  serviceAccount: boolean;
  disabled: boolean;
  orgId: string | null;
};

export type DatadogRestApi = {
  exchange(input: { site: DatadogSite; proof: CallerIdentityProof }): Promise<DatadogToken>;
  currentUser(input: { site: DatadogSite; accessToken: string }): Promise<DatadogIdentity>;
  searchMonitors(input: {
    site: DatadogSite;
    accessToken: string;
    query: string;
  }): Promise<unknown>;
};

export type DatadogFetch = (url: string, init: RequestInit) => Promise<Response>;

export class DatadogApiError extends Error {
  override name = "DatadogApiError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const DEFAULT_TOKEN_SECONDS = 15 * 60;
const ENDPOINTS = {
  token: "v2/delegated-token",
  user: "v2/current_user",
  monitors: "v1/monitor/search",
} as const;
export type DatadogEndpoint = keyof typeof ENDPOINTS;

export const datadogUrl = (site: DatadogSite, endpoint: DatadogEndpoint) =>
  `${datadogApiOrigin(site)}/api/${ENDPOINTS[endpoint]}`;
const b64 = (text: string) => Buffer.from(text).toString("base64");

export function delegatedProof(proof: CallerIdentityProof): string {
  return [b64(proof.body), b64(JSON.stringify(proof.headers)), proof.method, b64(proof.url)].join(
    "|",
  );
}

export function parseDelegatedToken(body: unknown, now: number): DatadogToken {
  const attributes = (body as { data?: { attributes?: Record<string, unknown> } } | null)?.data
    ?.attributes;
  const accessToken = attributes?.access_token;
  if (typeof accessToken !== "string" || accessToken === "" || accessToken.length > 16_384)
    throw new DatadogApiError(502, "Datadog returned no access token.");
  const expires = Number(attributes?.expires);
  const expiresAt = Number.isSafeInteger(expires) && expires > 0 ? expires * 1000 : null;
  return { accessToken, expiresAt: expiresAt ?? now + DEFAULT_TOKEN_SECONDS * 1000 };
}

export function parseIdentity(body: unknown): DatadogIdentity {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const attributes = (data?.attributes ?? {}) as Record<string, unknown>;
  const org = (data?.relationships as { org?: { data?: { id?: unknown } } } | undefined)?.org?.data
    ?.id;
  if (typeof data?.id !== "string") throw new DatadogApiError(502, "Datadog named no identity.");
  return {
    id: data.id.toLowerCase(),
    email: typeof attributes.email === "string" ? attributes.email.toLowerCase() : "",
    serviceAccount: attributes.service_account === true,
    disabled: attributes.disabled === true,
    orgId: typeof org === "string" ? org.toLowerCase() : null,
  };
}

export function httpDatadogRestApi(
  options: { fetch?: DatadogFetch; now?: () => number } = {},
): DatadogRestApi {
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;

  async function call(
    site: DatadogSite,
    endpoint: DatadogEndpoint,
    init: RequestInit & { headers: Record<string, string> },
    search = "",
  ): Promise<unknown> {
    const response = await send(`${datadogUrl(site, endpoint)}${search}`, {
      ...init,
      redirect: "error",
      headers: { Accept: "application/json", ...init.headers },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DatadogApiError(response.status, `Datadog answered ${response.status}.`);
    }
    return response.json().catch(() => {
      throw new DatadogApiError(502, "Datadog answered with something other than JSON.");
    });
  }

  return {
    async exchange(input) {
      const body = await call(input.site, "token", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Delegated ${delegatedProof(input.proof)}`,
        },
        body: "",
      });
      return parseDelegatedToken(body, now());
    },

    async currentUser(input) {
      const body = await call(input.site, "user", {
        method: "GET",
        headers: { Authorization: `Bearer ${input.accessToken}` },
      });
      return parseIdentity(body);
    },

    async searchMonitors(input) {
      const query = `?${new URLSearchParams({ query: input.query })}`;
      const headers = { Authorization: `Bearer ${input.accessToken}` };
      const body = await call(input.site, "monitors", { method: "GET", headers }, query);
      const monitors = (body as { monitors?: unknown } | null)?.monitors;
      if (!Array.isArray(monitors)) throw new DatadogApiError(502, "Datadog listed no monitors.");
      return monitors;
    },
  };
}
