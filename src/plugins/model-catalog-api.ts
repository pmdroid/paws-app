import type { PluginDefinition } from "./api";
import type { InferencePrice } from "./inference-api";

/* Invariant: A provider can list an entry under a different key from its public model ID.
 * Agents map prices to the exact listing key. Providers advertise the ID. */
export type CatalogModel = Readonly<{
  provider: string;
  listing: string;
  id: string;
  label: string;
  status: string | null;
  contextTokens: number | null;
  tools: boolean;
  usdPerMillionTokens: InferencePrice | null;
}>;

export interface ModelCatalog {
  readonly definition: PluginDefinition & Readonly<{ kind: "model-catalog" }>;
  // Security: Public metadata only. No account, credential or workspace is passed to this call.
  read(signal: AbortSignal): Promise<readonly CatalogModel[]>;
}

export type CatalogSnapshot = ReadonlyMap<string, ReadonlyMap<string, CatalogModel>>;
