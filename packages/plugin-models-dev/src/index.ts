import { PLUGIN_API_VERSION, type CatalogModel, type ModelCatalog } from "../../../src/plugins/api";

const URL = "https://models.dev/api.json";
const MAX_BYTES = 32 * 1024 * 1024;

type Request = (url: string, init: RequestInit) => Promise<Response>;

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function price(value: unknown) {
  const cost = fields(value);
  const input = amount(cost.input);
  const output = amount(cost.output);
  if (input === undefined || output === undefined) return null;
  const cacheRead = amount(cost.cache_read);
  const cacheWrite = amount(cost.cache_write);
  // Why: An invalid cache rate isn't the same as an omitted one. Keep the cost unknown.
  if (
    (cost.cache_read !== undefined && cacheRead === undefined) ||
    (cost.cache_write !== undefined && cacheWrite === undefined)
  )
    return null;
  return {
    input,
    output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

export function decodeCatalog(document: unknown): CatalogModel[] {
  const rows: CatalogModel[] = [];
  for (const [provider, vendor] of Object.entries(fields(document))) {
    for (const [listing, value] of Object.entries(fields(fields(vendor).models))) {
      const model = fields(value);
      const id = text(model.id);
      if (!id || !listing || !provider) continue;
      const context = fields(model.limit).context;
      rows.push({
        provider,
        listing,
        id,
        label: text(model.name) ?? id,
        status: text(model.status),
        contextTokens:
          typeof context === "number" && Number.isSafeInteger(context) && context > 0
            ? context
            : null,
        tools: model.tool_call === true,
        usdPerMillionTokens: price(model.cost),
      });
    }
  }
  if (!rows.length) throw new Error("models.dev returned no usable models.");
  return rows;
}

export function createModelsDev(request: Request = fetch): ModelCatalog {
  return {
    definition: {
      kind: "model-catalog",
      name: "models-dev",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: [],
    },
    async read(signal) {
      const response = await request(URL, { redirect: "error", credentials: "omit", signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`models.dev failed with status ${response.status}`);
      }
      // Security: Count decoded bytes, since a compressed response may have a smaller content length.
      let size = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error("The models.dev catalog exceeds 32 MB.");
        chunks.push(chunk);
      }
      return decodeCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    },
  };
}

export default () => createModelsDev();
