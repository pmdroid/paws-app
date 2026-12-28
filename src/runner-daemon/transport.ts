import { journalCaught } from "../journal";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent, request } from "node:https";
import {
  RUNNER_ANSWER_HEADER,
  RUNNER_IDENTITY_REJECTED,
  RUNNER_REVOKED_FENCED,
  RUNNER_TOKEN_HEADER,
} from "../runner-protocol";

const connections = new Agent({ keepAlive: true });

function staleConnection(error: unknown, req: ClientRequest, responded: boolean): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return req.reusedSocket && !responded && (code === "ECONNRESET" || code === "EPIPE");
}

export class RunnerRequestError extends Error {
  constructor(
    readonly status: number,
    readonly method?: string,
    readonly path?: string,
    readonly durationMs?: number,
    readonly reason?: string,
  ) {
    super(
      method === undefined
        ? `Runner request failed with HTTP ${status}.`
        : `Runner request ${method} ${path} failed with HTTP ${status} after ${durationMs} ms.`,
    );
    this.name = "RunnerRequestError";
  }
}

export function isIdentityRejected(error: unknown): error is RunnerRequestError {
  return (
    error instanceof RunnerRequestError &&
    error.status === 403 &&
    (error.reason === RUNNER_IDENTITY_REJECTED || error.reason === RUNNER_REVOKED_FENCED)
  );
}

export class RunnerTransportError extends Error {
  constructor(
    message: string,
    readonly host: string,
    readonly code: string | undefined,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "RunnerTransportError";
  }
}

/* Why: Only Paws can refuse for good. A 4xx from a proxy in front of it passes like any outage, except 413: the same request stays too large. */
export function proxyRefusal(
  input: { origin: string; method: string; path: string },
  response: IncomingMessage,
  elapsedMs: number,
): RunnerTransportError | null {
  const status = response.statusCode ?? 0;
  if (
    status < 400 ||
    status >= 500 ||
    status === 413 ||
    !input.path.startsWith("/v1/") ||
    response.headers[RUNNER_ANSWER_HEADER] !== undefined
  )
    return null;
  return new RunnerTransportError(
    `Runner request ${input.method} ${input.path} got HTTP ${status} from a proxy and not from Paws after ${elapsedMs} ms.`,
    endpointHost(new URL(input.origin)),
    `HTTP_${status}`,
    undefined,
  );
}

export function isTemporaryFailure(error: unknown): boolean {
  return (
    error instanceof RunnerTransportError ||
    (error instanceof RunnerRequestError &&
      (error.status >= 500 || [408, 425, 429].includes(error.status)))
  );
}

export function endpointHost(url: URL): string {
  return `${url.hostname}:${url.port || "443"}`;
}

export function transportFailure(
  error: unknown,
  url: URL,
  method: string,
  path: string,
  elapsedMs: number,
  timedOut = false,
): RunnerTransportError {
  const raw = (error as { code?: unknown } | null)?.code;
  const code = timedOut
    ? "ETIMEDOUT"
    : typeof raw === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(raw)
      ? raw
      : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  return new RunnerTransportError(
    `Runner request ${method} ${path} failed after ${elapsedMs} ms: ${detail}`,
    endpointHost(url),
    code,
    error,
  );
}

export function httpsOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Runner endpoints require an HTTPS origin.");
  return url.origin;
}

type PawsRequest = {
  origin: string;
  path: string;
  method: "GET" | "POST";
  serverCa?: string;
  token?: string;
  runGrant?: string;
};
type RunnerRequest = PawsRequest & { body?: unknown };

// Security: Every request to Paws starts here, so each one checks the address and carries the token.
export function pawsRequest(
  input: PawsRequest,
  options: {
    agent: Agent | false;
    headers: Record<string, string | number>;
    signal?: AbortSignal;
  },
  answered?: (response: IncomingMessage) => void,
): ClientRequest {
  return request(
    new URL(input.path, input.origin),
    {
      method: input.method,
      agent: options.agent,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(input.serverCa ? { ca: input.serverCa } : {}),
      headers: {
        ...options.headers,
        ...(input.token ? { [RUNNER_TOKEN_HEADER]: input.token } : {}),
        ...(input.runGrant ? { authorization: `Bearer ${input.runGrant}` } : {}),
      },
    },
    answered,
  );
}

export async function requestJson(input: RunnerRequest, timeoutMs?: number): Promise<unknown> {
  const bytes = await requestBytes(input, "application/json", 16 * 1024 * 1024, timeoutMs);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Runner response is not valid JSON.");
  }
}

export function requestStream(
  input: RunnerRequest,
  accept: string,
  limit: number,
  onData: (chunk: Buffer) => void,
  timeoutMs: number,
): Promise<Record<string, string | string[] | undefined>> {
  return sendStream(input, accept, limit, onData, timeoutMs, connections);
}

function sendStream(
  input: RunnerRequest,
  accept: string,
  limit: number,
  onData: (chunk: Buffer) => void,
  timeoutMs: number,
  agent: Agent | false,
): Promise<Record<string, string | string[] | undefined>> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  return new Promise((resolve, reject) => {
    const body = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
    const url = new URL(input.path, input.origin);
    let timedOut = false;
    let responded = false;
    const req = pawsRequest(
      input,
      {
        agent,
        headers: {
          accept,
          ...(body ? { "content-type": "application/json", "content-length": body.length } : {}),
        },
      },
      (response) => {
        responded = true;
        const ok = Boolean(
          response.statusCode && response.statusCode >= 200 && response.statusCode < 300,
        );
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          if (!ok) return;
          length += chunk.length;
          if (length > limit) {
            req.destroy(new Error("Runner response exceeds the allowed size."));
            return;
          }
          try {
            onData(chunk);
          } catch (error) {
            req.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        });
        response.on("error", reject);
        response.on("aborted", () => reject(new Error("Runner response was cut off.")));
        response.on("end", () => {
          if (!ok) {
            reject(
              proxyRefusal(input, response, elapsed()) ??
                new RunnerRequestError(
                  response.statusCode ?? 0,
                  input.method,
                  input.path,
                  elapsed(),
                ),
            );
            return;
          }
          resolve(response.headers);
        });
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(new Error("Runner request timed out."));
    }, timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (error) => {
      if (agent && !timedOut && staleConnection(error, req, responded))
        return resolve(sendStream(input, accept, limit, onData, timeoutMs, false));
      reject(transportFailure(error, url, input.method, input.path, elapsed(), timedOut));
    });
    req.end(body);
  });
}

export function requestBytes(
  input: RunnerRequest,
  accept: string,
  limit: number,
  timeoutMs = 30_000,
): Promise<Buffer> {
  return sendBytes(input, accept, limit, timeoutMs, connections);
}

function sendBytes(
  input: RunnerRequest,
  accept: string,
  limit: number,
  timeoutMs: number,
  agent: Agent | false,
): Promise<Buffer> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  return new Promise((resolve, reject) => {
    const body = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
    const url = new URL(input.path, input.origin);
    let timedOut = false;
    let responded = false;
    const req = pawsRequest(
      input,
      {
        agent,
        headers: {
          accept,
          ...(body ? { "content-type": "application/json", "content-length": body.length } : {}),
        },
      },
      (response) => {
        responded = true;
        const chunks: Buffer[] = [];
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > limit) {
            req.destroy(new Error("Runner response exceeds the allowed size."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(
              proxyRefusal(input, response, elapsed()) ??
                new RunnerRequestError(
                  response.statusCode ?? 0,
                  input.method,
                  input.path,
                  elapsed(),
                  errorReason(Buffer.concat(chunks)),
                ),
            );
            return;
          }
          resolve(Buffer.concat(chunks));
        });
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(new Error("Runner request timed out."));
    }, timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (error) => {
      if (agent && !timedOut && staleConnection(error, req, responded))
        return resolve(sendBytes(input, accept, limit, timeoutMs, false));
      reject(transportFailure(error, url, input.method, input.path, elapsed(), timedOut));
    });
    req.end(body);
  });
}

function errorReason(body: Buffer): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof parsed.error === "string" &&
      parsed.error.length > 0 &&
      parsed.error.length <= 1024
    )
      return parsed.error;
  } catch (error) {
    journalCaught(error, "runner-daemon.errorReason.parse", null, "error body may not be JSON");
  }
  return undefined;
}
