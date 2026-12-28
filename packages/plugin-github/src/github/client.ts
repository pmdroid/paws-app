import { redact } from "../git";
import {
  GITHUB_WORKSPACE_RETRY_MS,
  GitHubHttpError,
  GitHubNetworkError,
  type GitHubResponse,
} from "../host-fault";
import { isTransient, rateLimitedBody } from "../helpers";
import { journalCaught, defaultRecorder, type MetricsRecorder } from "../runtime";
import { type GitHubClient } from "./types";
import { githubCallerFor, observeGitHubCall, observeGitHubRemaining } from "./call-metrics";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createFetchGitHubClient(
  fetchCall: FetchLike = fetch,
  baseUrl = "https://api.github.com",
  metrics: MetricsRecorder = defaultRecorder,
  uploadsUrl = "https://uploads.github.com",
): GitHubClient {
  const fetchImpl: FetchLike = async (input, init) => {
    const response = await fetchCall(input, init);
    const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
    observeGitHubRemaining(metrics, response.headers, authorization?.slice(7) ?? "");
    return response;
  };
  const client: GitHubClient = {
    async request({ method, path, token, body, signal, accept, uploads }): Promise<GitHubResponse> {
      signal?.throwIfAborted();
      if (accept) return requestText(fetchImpl, `${baseUrl}${path}`, token, signal, accept);
      const raw = body instanceof Uint8Array;
      const response = await fetchImpl(`${uploads ? uploadsUrl : baseUrl}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "paws",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body === undefined
            ? {}
            : { "Content-Type": raw ? "application/octet-stream" : "application/json" }),
        },
        body:
          body === undefined
            ? undefined
            : raw
              ? (body as Uint8Array<ArrayBuffer>)
              : JSON.stringify(body),
        signal,
        ...(uploads ? { redirect: "manual" as const } : {}),
      });
      const received = await response.text();
      const text = response.ok && path !== "/graphql" ? received : redact(token, received);
      let parsed: unknown = {};
      if (text !== "") {
        try {
          parsed = JSON.parse(text);
        } catch {
          journalCaught(new SyntaxError("Invalid JSON from GitHub"), "client.request.parse", null);
          parsed = text;
        }
      }
      const requestId = response.headers.get("x-github-request-id");
      const link = response.headers.get("link");
      return checkedResponse({
        status: response.status,
        body: parsed,
        ...(link ? { link } : {}),
        ...limitsOf(response, parsed),
        ...(requestId ? { requestId } : {}),
      });
    },
  };
  return {
    async request(input) {
      const started = performance.now();
      const resource = input.path === "/graphql" ? "graphql" : "core";
      const call = { caller: githubCallerFor(input.path), token: input.token, resource };
      try {
        const response = await client.request(input);
        observeGitHubCall(metrics, call, started, response.status, false);
        return response;
      } catch (error) {
        if (error instanceof GitHubHttpError)
          observeGitHubCall(metrics, call, started, error.status, error.status < 500);
        else if (!input.signal?.aborted) {
          observeGitHubCall(metrics, call, started, null, false);
          throw safeFetchFailure(error, input.token);
        }
        throw error;
      }
    },
  };
}

function retryAfterHeaderMs(headers: Headers): number | undefined {
  const seconds = headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(seconds)) return Number(seconds) * 1000;
  const reset = headers.get("x-ratelimit-reset")?.trim() ?? "";
  if (headers.get("x-ratelimit-remaining")?.trim() !== "0" || !/^\d+$/.test(reset))
    return undefined;
  return Math.max(0, Number(reset) * 1000 - Date.now());
}

export function limitsOf(
  response: Response,
  body?: unknown,
): Pick<GitHubResponse, "retryAfterMs" | "rateLimitResetAt"> {
  const reset = response.headers.get("x-ratelimit-reset")?.trim() ?? "";
  const spent =
    (response.status === 403 ||
      response.status === 429 ||
      rateLimitedBody((body as { errors?: unknown } | null)?.errors)) &&
    response.headers.get("x-ratelimit-remaining")?.trim() === "0";
  const retryAfterMs =
    retryAfterHeaderMs(response.headers) ?? (spent ? GITHUB_WORKSPACE_RETRY_MS : undefined);
  return {
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(spent && /^\d+$/.test(reset) ? { rateLimitResetAt: Number(reset) * 1000 } : {}),
  };
}

/* Why: A GET whose body is text. A redirect (Actions log downloads go to signed storage URLs) is
 * followed by hand so the token is not sent to the other host.
 */
async function requestText(
  fetchImpl: FetchLike,
  url: string,
  token: string,
  signal: AbortSignal | undefined,
  accept: "text" | "diff" | "zip",
): Promise<GitHubResponse> {
  const read = async (from: Response) => {
    if (accept === "text") return redact(token, await from.text());
    // Security: Only successful patches and archives are inputs. An error's bytes can contain credentials.
    if (from.status !== 200) {
      await from.body?.cancel();
      return null;
    }
    return new Uint8Array(await from.arrayBuffer());
  };
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      ...(accept === "diff" ? { Accept: "application/vnd.github.diff" } : {}),
      Authorization: `Bearer ${token}`,
      "User-Agent": "paws",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    redirect: "manual",
    signal,
  });
  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && location) {
    await response.body?.cancel();
    const target = await fetchImpl(location, { method: "GET", signal });
    return checkedResponse({
      status: target.status,
      body: await read(target),
      ...limitsOf(target),
    });
  }
  return checkedResponse({
    status: response.status,
    body: await read(response),
    ...limitsOf(response),
  });
}

export function repoApiPath(owner: string, repo: string, suffix: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

function checkedResponse(response: GitHubResponse): GitHubResponse {
  const error = new GitHubHttpError(response);
  if (isTransient(error)) throw error;
  return response;
}

// Security: A network exception can echo the credential in its message or a nested cause.
export function safeFetchFailure(error: unknown, token: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (
    isTransient(error) ||
    redact(token, message) !== message ||
    (error instanceof Error && error.cause !== undefined)
  )
    return new GitHubNetworkError(error, token);
  return error;
}
