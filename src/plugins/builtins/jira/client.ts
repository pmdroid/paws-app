// A small Jira Cloud REST client: Basic auth with an account email and API token, one site.

export type JiraFetch = (url: string, init: RequestInit) => Promise<Response>;

export type JiraErrorCode =
  | "invalid_site"
  | "unauthorized"
  | "forbidden"
  | "missing"
  | "rate_limited"
  | "timeout"
  | "unreachable"
  | "invalid_response"
  | "jira";

export class JiraError extends Error {
  constructor(
    readonly code: JiraErrorCode,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    // Never attach the request, the response body or the token.
    super(message);
    this.name = "JiraError";
  }
}

const SITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;

/**
 * The Jira Cloud host a site setting names: `acme`, `acme.atlassian.net` or
 * `https://acme.atlassian.net/`. Anything that isn't an Atlassian Cloud host is refused, so the
 * token is only ever sent to Atlassian.
 */
export function jiraSiteHost(site: string): string | null {
  const trimmed = site
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "");
  const host = trimmed.includes(".") ? trimmed : `${trimmed}.atlassian.net`;
  return SITE_HOST.test(host) ? host : null;
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A Jira id or key, as text. Jira sends ids as strings in some places and numbers in others. */
export function idText(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return null;
}

function messageFor(status: number): [JiraErrorCode, string] {
  if (status === 401) return ["unauthorized", "Jira refused the email and API token."];
  if (status === 403) return ["forbidden", "The Jira account isn't allowed to do this."];
  if (status === 404) return ["missing", "Jira has no such item, or the account can't see it."];
  if (status === 429) return ["rate_limited", "Jira asked Paws to slow down."];
  return ["jira", `Jira answered with status ${status}.`];
}

function retryAfter(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (header === null) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
}

export type JiraClientOptions = {
  host: string;
  email: string;
  apiToken: string;
  fetch?: JiraFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type JiraRequest = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Readonly<Record<string, string>>;
  body?: unknown;
  signal?: AbortSignal;
};

export type JiraClient = {
  host: string;
  /** The response body, or null for 204 and for a 404 when `missingIsNull` is set. */
  request(path: string, request?: JiraRequest & { missingIsNull?: boolean }): Promise<unknown>;
};

export function createJiraClient(options: JiraClientOptions): JiraClient {
  if (!SITE_HOST.test(options.host))
    throw new JiraError("invalid_site", "The Jira site must be an atlassian.net site.");
  const http = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const authorization = `Basic ${Buffer.from(`${options.email}:${options.apiToken}`).toString("base64")}`;

  return {
    host: options.host,
    async request(path, request = {}) {
      if (!path.startsWith("/rest/")) throw new JiraError("invalid_site", "Not a Jira REST path.");
      const url = new URL(`https://${options.host}${path}`);
      for (const [name, value] of Object.entries(request.query ?? {}))
        url.searchParams.set(name, value);
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (request.signal) signals.push(request.signal);
      if (options.signal) signals.push(options.signal);
      let response: Response;
      try {
        response = await http(url.toString(), {
          method: request.method ?? "GET",
          redirect: "error",
          headers: {
            accept: "application/json",
            authorization,
            ...(request.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          signal: AbortSignal.any(signals),
        });
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError")
        )
          throw new JiraError("timeout", "Jira did not answer in time.");
        throw new JiraError("unreachable", "Paws could not reach Jira.");
      }
      if (response.status === 404 && request.missingIsNull) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel();
        const [code, message] = messageFor(response.status);
        throw new JiraError(code, message, response.status, retryAfter(response));
      }
      if (response.status === 204) return null;
      const body = await response.text();
      if (body.length === 0) return null;
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw new JiraError("invalid_response", "Jira sent a response Paws could not read.");
      }
    },
  };
}
