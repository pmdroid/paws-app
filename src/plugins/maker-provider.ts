import type { InferenceProtocol, KeyProvider } from "./inference-api";

type Request = (url: string, init?: RequestInit) => Promise<Response>;

/* Why: Anthropic and OpenAI list their models only for a key, so their models and prices come from models.dev. */
export function makerProvider(
  options: Pick<
    KeyProvider,
    "definition" | "label" | "key" | "endpoints" | "signIns" | "helpers"
  > & {
    modelsDev: string;
    keyHeaders(key: string): Readonly<Record<string, string>>;
    keyCheck: { url: string; headers?: Readonly<Record<string, string>> };
  },
  request: Request = fetch,
): KeyProvider {
  const { definition, label, signIns, key: keyText, endpoints, modelsDev, keyCheck } = options;
  return {
    definition,
    label,
    ...(signIns && { signIns }),
    key: keyText,
    helpers: options.helpers,
    endpoints,
    keyHeaders: (_protocol, key) => options.keyHeaders(key),
    refused: () => null,
    async checkKey(key, signal) {
      const response = await request(keyCheck.url, {
        headers: { ...keyCheck.headers, ...options.keyHeaders(key) },
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      if (response.ok) return true;
      throw new Error(`${label} key check failed with status ${response.status}`);
    },
    catalogProvider: modelsDev,
    async models(_signal, catalog) {
      if (!catalog?.length) throw new Error(`The model catalog doesn't list ${modelsDev}.`);
      const protocols = Object.keys(endpoints) as InferenceProtocol[];
      return catalog.flatMap(
        ({ provider, status, id, label: modelLabel, contextTokens, tools, usdPerMillionTokens }) =>
          provider !== modelsDev || status === "deprecated"
            ? []
            : [
                {
                  id,
                  label: modelLabel,
                  contextTokens,
                  tools,
                  protocols,
                  price: usdPerMillionTokens,
                },
              ],
      );
    },
  };
}
