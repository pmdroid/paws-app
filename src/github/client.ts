import { isTransient } from "../core";
import { GITHUB_WORKSPACE_RETRY_MS } from "./workspace-fault";
import {
  GitHubHttpError,
  GitHubNetworkError,
  type GitHubClient,
  type GitHubResponse,
} from "./types";
import { journalCaught } from "../journal";
import { defaultRecorder, type MetricsRecorder } from "../metrics";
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
      const text = await response.text();
      let parsed: unknown = {};
      if (text !== "") {
        try {
          parsed = JSON.parse(text);
        } catch (caughtError1) {
          journalCaught(caughtError1, "client.request.parse", null);
          parsed = text;
        }
      }
      const requestId = response.headers.get("x-github-request-id");
      const link = response.headers.get("link");
      return checkedResponse({
        status: response.status,
        body: parsed,
        ...(link ? { link } : {}),
        ...limitsOf(response),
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
          if (isTransient(error)) throw new GitHubNetworkError(error);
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

function limitsOf(response: Response): Pick<GitHubResponse, "retryAfterMs" | "rateLimitResetAt"> {
  const reset = response.headers.get("x-ratelimit-reset")?.trim() ?? "";
  const spent =
    (response.status === 403 || response.status === 429) &&
    response.headers.get("x-ratelimit-remaining")?.trim() === "0";
  const retryAfterMs =
    retryAfterHeaderMs(response.headers) ?? (spent ? GITHUB_WORKSPACE_RETRY_MS : undefined);
  return {
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(spent && /^\d+$/.test(reset) ? { rateLimitResetAt: Number(reset) * 1000 } : {}),
  };
}

export function githubRateLimitResetAt(error: unknown, now: number, depth = 0): number | null {
  if (typeof error !== "object" || error === null || depth > 3) return null;
  if (error instanceof GitHubHttpError && (error.status === 403 || error.status === 429)) {
    const deadlines = [
      error.rateLimitResetAt,
      error.retryAfterMs === undefined ? undefined : now + error.retryAfterMs,
    ].filter((at): at is number => at !== undefined);
    if (deadlines.length > 0) return Math.max(...deadlines);
  }
  return githubRateLimitResetAt((error as { cause?: unknown }).cause, now, depth + 1);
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
  const read = (from: Response) =>
    accept === "text" ? from.text() : from.arrayBuffer().then((buffer) => new Uint8Array(buffer));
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
