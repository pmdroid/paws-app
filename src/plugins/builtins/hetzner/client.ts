import { setTimeout as delay } from "node:timers/promises";

const API = "https://api.hetzner.cloud/v1";
export type HetznerRequest = "get" | "create" | "sleep" | "wake" | "delete" | "firewall";
type HetznerErrorCode =
  | "invalid_config"
  | "no_token"
  | "unauthorized"
  | "missing"
  | "quota"
  | "conflict"
  | "locked"
  | "rate_limited"
  | "timeout"
  | "unreachable"
  | "invalid_response"
  | "provider"
  | "firewall";

export class HetznerVmError extends Error {
  constructor(
    readonly operation: HetznerRequest,
    readonly code: HetznerErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    // Never attach the request, response body, token, cloud-init or root password.
    super(message);
    this.name = "HetznerVmError";
  }
}

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function invalid(operation: HetznerRequest) {
  return new HetznerVmError(operation, "invalid_response", "Hetzner returned an invalid response.");
}

function classify(status: number, body: unknown): HetznerErrorCode {
  const providerCode = object(object(body)?.error)?.code;
  if (providerCode === "resource_limit_exceeded") return "quota";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "missing";
  if (providerCode === "locked") return "locked";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "provider";
}

export type HetznerTransportOptions = {
  readToken: () => string | null | Promise<string | null>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  pollMs?: number;
};

export function createHetznerTransport(options: HetznerTransportOptions) {
  const http = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 500;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120_000 ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 1 ||
    pollMs > 5_000
  ) {
    throw new HetznerVmError("get", "invalid_config", "Invalid Hetzner request timing.");
  }

  return async function within<T>(
    operation: HetznerRequest,
    run: (request: HetznerHttp) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timedOut = new HetznerVmError(
      operation,
      "timeout",
      "Hetzner did not respond before the operation deadline. Reconcile by VM name before retrying.",
    );
    const stop = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      stop.reject(timedOut);
      controller.abort();
    }, timeoutMs);
    const signal = controller.signal;

    try {
      return await Promise.race([
        stop.promise,
        (async () => {
          const token = (await options.readToken())?.trim();
          if (!token || /\s/.test(token)) {
            throw new HetznerVmError(
              operation,
              "no_token",
              "No usable Hetzner Cloud token is set.",
            );
          }
          async function request(
            method: "GET" | "POST" | "DELETE",
            path: string,
            body?: object,
          ): Promise<unknown> {
            signal.throwIfAborted();
            let response: Response;
            try {
              response = await http(API + path, {
                method,
                headers: {
                  authorization: `Bearer ${token}`,
                  accept: "application/json",
                  ...(body === undefined ? {} : { "content-type": "application/json" }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal,
                redirect: "error",
              });
            } catch {
              throw signal.aborted
                ? timedOut
                : new HetznerVmError(operation, "unreachable", "Could not reach Hetzner Cloud.");
            }
            if (response.ok && response.status === 204) return null;

            let value: unknown;
            try {
              value = await response.json();
            } catch {
              if (response.ok) throw invalid(operation);
              value = null;
            }
            if (!response.ok) {
              throw new HetznerVmError(
                operation,
                classify(response.status, value),
                `Hetzner Cloud rejected the ${operation} request (HTTP ${response.status}).`,
                response.status,
              );
            }
            return value;
          }
          return run({
            request,
            poll: async () => void (await delay(pollMs, undefined, { signal })),
          });
        })(),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export type HetznerHttp = {
  request(method: "GET" | "POST" | "DELETE", path: string, body?: object): Promise<unknown>;
  poll(): Promise<void>;
};
