import { helpers } from "./helpers";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  requestToolTypes,
  type InferencePrice,
  type InferenceProvider,
} from "../../../src/plugins/api";

const API = "https://openrouter.ai/api";
const PROTOCOLS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;

const Models = z.object({ data: z.array(z.unknown()) });
const Model = z.looseObject({
  id: z.string().min(1),
  name: z.string().nullish(),
  context_length: z.number().int().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  pricing: z
    .looseObject({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
      input_cache_write: z.string().optional(),
    })
    .nullish(),
});
type Pricing = z.infer<typeof Model>["pricing"];

/* Why: OpenRouter lists USD per token as text. */
function perMillion(text: string | undefined) {
  const value = text?.trim() ? Number(text) : Number.NaN;
  return Number.isFinite(value) && value >= 0 ? Number((value * 1_000_000).toFixed(6)) : undefined;
}

function priceOf(pricing: Pricing): InferencePrice | null {
  const input = perMillion(pricing?.prompt);
  const output = perMillion(pricing?.completion);
  if (input === undefined || output === undefined) return null;
  const cacheRead = perMillion(pricing?.input_cache_read);
  const cacheWrite = perMillion(pricing?.input_cache_write);
  return {
    input,
    output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

/* Why: OpenRouter's own entries, and those with a price below zero, pick another model per request. */
const picksPerRequest = (id: string, pricing: Pricing) =>
  id.startsWith("openrouter/") || Number(pricing?.prompt) < 0;

/* Security: Each of these lets OpenRouter use another model, service or account setting than the one Paws chose. */
const REFUSED = ["models", "fallbacks", "route", "preset", "plugins", "provider"];

export function createProvider(
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): InferenceProvider {
  return {
    definition: definePlugin({
      kind: "inference-provider",
      name: "openrouter",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.3.0",
      needs: [],
    }),
    helpers,
    label: "OpenRouter",
    key: {
      label: "OpenRouter API key",
      description:
        "OpenRouter takes what the work uses from your credits there. Paws uses the key where paws.yaml names openrouter as the provider.",
      link: { label: "Get an OpenRouter API key", url: "https://openrouter.ai/keys" },
    },
    endpoints: {
      "openai-chat": `${API}/v1`,
      "openai-responses": `${API}/v1`,
      "anthropic-messages": API,
    },
    keyHeaders: (_protocol, key) => ({ authorization: `Bearer ${key}` }),
    refused: (_protocol, body) =>
      REFUSED.find((field) => Object.hasOwn(body, field)) ??
      (requestToolTypes(body).some((type) => type.startsWith("openrouter:")) ? "tools" : null),
    async checkKey(key, signal) {
      const response = await request(`${API}/v1/key`, {
        headers: { authorization: `Bearer ${key}` },
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      if (response.ok) return true;
      throw new Error(`OpenRouter key check failed with status ${response.status}`);
    },
    async models(signal) {
      const response = await request(`${API}/v1/models`, { redirect: "error", signal });
      if (!response.ok) throw new Error(`OpenRouter models failed with status ${response.status}`);
      // Why: One entry in a shape Paws doesn't know must not hide the hundreds of others.
      const known = Models.parse(await response.json()).data.flatMap((entry) => {
        const model = Model.safeParse(entry);
        return model.success ? [model.data] : [];
      });
      if (!known.length) throw new Error("OpenRouter lists no model that Paws can read");
      return known
        .filter(({ id, pricing }) => !picksPerRequest(id, pricing))
        .map(({ id, name, context_length: context, supported_parameters: supported, pricing }) => ({
          id,
          label: name || id,
          contextTokens: context && context > 0 ? context : null,
          tools: supported?.includes("tools") ?? false,
          protocols: PROTOCOLS,
          price: priceOf(pricing),
        }));
    },
  };
}

export default () => createProvider();
