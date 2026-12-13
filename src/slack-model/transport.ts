import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { PROVIDER_SPECS, sameModel, type ModelFetch, type ModelProvider } from "./providers";

export type TransportFailure =
  | "policy"
  | "uncertain"
  | "bad_response"
  | "model_mismatch"
  | "rejected_key"
  | "billing"
  | "forbidden"
  | "unknown_model"
  | "rate_limited"
  | "bad_request"
  | "provider_error";

export type TransportState = {
  requests: number;
  failure: TransportFailure | null;
  responseModel: string | null;
};

export type ProviderPolicy = {
  provider: ModelProvider;
  model: string;
  zeroDataRetention: boolean;
};

const RESPONSE_BYTES = 4 * 1024 * 1024;

export function openRouterPreferences(zeroDataRetention: boolean) {
  return {
    allow_fallbacks: false,
    require_parameters: true,
    data_collection: "deny" as const,
    ...(zeroDataRetention ? { zdr: true } : {}),
  };
}

type Json = Record<string, unknown>;

function sameJson(left: unknown, right: unknown): boolean {
  return Bun.deepEquals(left, right, true);
}

function bodyBreaksPolicy(policy: ProviderPolicy, body: Json): boolean {
  if (body.model !== policy.model || body.stream === true) return true;
  if (policy.provider === "openai")
    return (
      body.store !== false ||
      "previous_response_id" in body ||
      "conversation" in body ||
      "metadata" in body
    );
  if (policy.provider === "openrouter")
    return (
      "models" in body ||
      "route" in body ||
      !sameJson(body.provider, openRouterPreferences(policy.zeroDataRetention))
    );
  return false;
}

function statusFailure(status: number): TransportFailure {
  if (status === 401) return "rejected_key";
  if (status === 402) return "billing";
  if (status === 403) return "forbidden";
  if (status === 404) return "unknown_model";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 413 || status === 422) return "bad_request";
  return "provider_error";
}

class TransportRefused extends Error {
  constructor(readonly failure: TransportFailure) {
    super(`The model request was stopped: ${failure}.`);
    this.name = "TransportRefused";
  }
}

const aborted = (error: unknown) =>
  error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function replayed(response: Response, text: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, headers });
}

async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function guardedFetch(
  policy: ProviderPolicy,
  fetch: ModelFetch,
  state: TransportState,
): typeof globalThis.fetch {
  const endpoint = PROVIDER_SPECS[policy.provider].endpoint;
  const refuse = (failure: TransportFailure): never => {
    state.failure ??= failure;
    throw new TransportRefused(failure);
  };
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (urlOf(input) !== endpoint || (init?.method ?? "GET").toUpperCase() !== "POST")
      refuse("policy");
    let body: Json;
    try {
      body = JSON.parse(String(init?.body)) as Json;
    } catch {
      return refuse("policy");
    }
    if (bodyBreaksPolicy(policy, body)) refuse("policy");
    state.requests++;
    let response: Response;
    try {
      response = await fetch(endpoint, { ...init, redirect: "error" });
    } catch (error) {
      if (aborted(error)) throw error;
      return refuse("uncertain");
    }
    let text: string | null;
    try {
      text = await readCapped(response);
    } catch (error) {
      if (aborted(error)) throw error;
      return refuse("uncertain");
    }
    if (!response.ok) {
      state.failure ??= statusFailure(response.status);
      return replayed(response, text ?? "");
    }
    if (text === null) return refuse("bad_response");
    let answered: unknown;
    try {
      answered = (JSON.parse(text) as Json).model;
    } catch {
      return refuse("bad_response");
    }
    if (typeof answered === "string") state.responseModel = answered;
    if (policy.provider === "openrouter" && !sameModel(policy.model, answered))
      refuse("model_mismatch");
    return replayed(response, text);
  };
  return guarded as typeof globalThis.fetch;
}

export function languageModel(
  policy: ProviderPolicy,
  apiKey: string,
  fetch: typeof globalThis.fetch,
): LanguageModel {
  if (policy.provider === "anthropic")
    return createAnthropic({ apiKey, baseURL: "https://api.anthropic.com/v1", fetch }).messages(
      policy.model,
    );
  if (policy.provider === "openai")
    return createOpenAI({ apiKey, baseURL: "https://api.openai.com/v1", fetch }).chat(policy.model);
  return createOpenRouter({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    compatibility: "strict",
    fetch,
  }).chat(policy.model, { provider: openRouterPreferences(policy.zeroDataRetention) });
}

export function providerOptions(policy: ProviderPolicy) {
  return policy.provider === "openai" ? { openai: { store: false } } : undefined;
}
