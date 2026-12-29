import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { INFERENCE_PROTOCOLS, type InferenceProtocol } from "../core";
import type { Q } from "../db";

export type Provider = NonNullable<Q["inference"]>["providers"][number];

export const formatFor = (
  { endpoints }: Provider,
  offered: readonly string[] = INFERENCE_PROTOCOLS,
) => INFERENCE_PROTOCOLS.find((format) => endpoints[format] && offered.includes(format));

type Route = { format: InferenceProtocol; address: string; model: string };

/* Security: The key goes only to the address that the provider's plugin names, never on to where that address redirects. */
export function client({ format, address, model }: Route, apiKey: string, send = fetch) {
  const once = (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    send(url, { ...init, redirect: "error" });
  if (format === "anthropic-messages") {
    // Why: Anthropic takes a key only as `x-api-key`, and others with its format may take it only as a bearer.
    const either = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await once(url, init);
      if (answer.status !== 401) return answer;
      await answer.body?.cancel();
      const headers = new Headers(init?.headers);
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${apiKey}`);
      return once(url, { ...init, headers });
    };
    // Why: Claude adds `/v1` to an Anthropic address by itself, and this client doesn't.
    return createAnthropic({ apiKey, baseURL: `${address}/v1`, fetch: either as typeof fetch })(
      model,
    );
  }
  const openai = createOpenAI({ apiKey, baseURL: address, fetch: once as typeof fetch });
  return format === "openai-responses" ? openai.responses(model) : openai.chat(model);
}
