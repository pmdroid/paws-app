import { MODELS_DEV_URL } from "../core";
import type {
  InferenceModel,
  InferencePrice,
  InferenceProtocol,
  KeyProvider,
} from "./inference-api";

type Request = (url: string, init?: RequestInit) => Promise<Response>;

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const tokens = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

function priceFrom(value: unknown): InferencePrice | null {
  const cost = fields(value);
  const [input, output] = [amount(cost.input), amount(cost.output)];
  if (input === undefined || output === undefined) return null;
  const [cacheRead, cacheWrite] = [amount(cost.cache_read), amount(cost.cache_write)];
  return {
    input,
    output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

function modelsFromModelsDev(
  document: unknown,
  provider: string,
  protocols: readonly InferenceProtocol[],
): InferenceModel[] {
  const providers = fields(document);
  if (!Object.hasOwn(providers, provider)) throw new Error(`models.dev doesn't list ${provider}`);
  return Object.values(fields(fields(providers[provider]).models)).flatMap((value) => {
    const entry = fields(value);
    const id = text(entry.id);
    // Why: One entry in a new shape must not hide the other models.
    if (!id || entry.status === "deprecated") return [];
    return [
      {
        id,
        label: text(entry.name) ?? id,
        contextTokens: tokens(fields(entry.limit).context),
        tools: entry.tool_call === true,
        protocols,
        price: priceFrom(entry.cost),
      },
    ];
  });
}

/* Why: Anthropic and OpenAI list their models only for a key, so their models and prices come from models.dev. */
export function makerProvider(
  options: Pick<KeyProvider, "definition" | "label" | "key" | "endpoints" | "signIns"> & {
    modelsDev: string;
    keyCheck: { url: string; headers(key: string): Record<string, string> };
  },
  request: Request = fetch,
): KeyProvider {
  const { definition, label, signIns, key: keyText, endpoints, modelsDev, keyCheck } = options;
  return {
    definition,
    label,
    ...(signIns && { signIns }),
    key: keyText,
    endpoints,
    async checkKey(key, signal) {
      const response = await request(keyCheck.url, {
        headers: keyCheck.headers(key),
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      if (response.ok) return true;
      throw new Error(`${label} key check failed with status ${response.status}`);
    },
    async models(signal) {
      const response = await request(MODELS_DEV_URL, { redirect: "error", signal });
      if (!response.ok) throw new Error(`models.dev failed with status ${response.status}`);
      return modelsFromModelsDev(
        await response.json(),
        modelsDev,
        Object.keys(endpoints) as InferenceProtocol[],
      );
    },
  };
}
