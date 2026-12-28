import type { InferenceProtocol } from "../core";
import type { PluginActions, PluginDefinition } from "./api";
import type { OptionText } from "./option-text";

export type { InferenceProtocol };

/* Invariant: USD per million tokens. Without a cache price, reused input costs what input costs. */
export type InferencePrice = Readonly<{
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}>;

export type InferenceModel = Readonly<{
  id: string;
  label: string;
  contextTokens: number | null;
  tools: boolean;
  protocols: readonly InferenceProtocol[];
  price: InferencePrice | null;
}>;

export interface InferenceProvider extends Partial<PluginActions> {
  readonly definition: PluginDefinition & Readonly<{ kind: "inference-provider" }>;
  readonly label: string;
  /* Invariant: The text that the settings page shows where a key of this provider is saved. */
  readonly key: OptionText;
  // Why: A coding agent adds its own path to the base address, and each format has another one.
  readonly endpoints: Readonly<Partial<Record<InferenceProtocol, `https://${string}`>>>;
  /* Security: False only when the provider refuses the key. Any other failure throws, and no message holds the key. */
  checkKey(key: string, signal: AbortSignal): Promise<boolean>;
  // Invariant: Needs no key, and leaves out entries that pick another model per request.
  models(signal: AbortSignal): Promise<readonly InferenceModel[]>;
}
