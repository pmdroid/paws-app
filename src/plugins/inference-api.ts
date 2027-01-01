import type { InferenceHelpers, InferenceProtocol } from "../core";
import type { AgentSignIn } from "./agent-api";
import type { PluginActions, PluginDefinition } from "./api";
import type { CatalogModel } from "./model-catalog-api";
import type { OptionText } from "./option-text";

export type { InferenceProtocol, InferenceHelpers };
export type {
  HelperPost,
  HelperReply,
  HelperFailure,
  HelperOperation,
  GenerateHelper,
} from "../core";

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

/* Invariant: A plan login that works in the one coding agent it names. */
export type ProviderSignIn = AgentSignIn & Readonly<{ agent: string }>;

/* Invariant: Offers plan logins, an API key or both. The four parts of a key come together or not at all. */
export interface InferenceProvider extends Partial<PluginActions> {
  readonly definition: PluginDefinition & Readonly<{ kind: "inference-provider" }>;
  readonly label: string;
  readonly helpers?: InferenceHelpers;
  readonly signIns?: readonly ProviderSignIn[];
  /* Invariant: The text that the settings page shows where a key of this provider is saved. */
  readonly key?: OptionText;
  // Why: A coding agent adds its own path to the base address, and each format has another one.
  readonly endpoints?: Readonly<Partial<Record<InferenceProtocol, `https://${string}`>>>;
  /* Security: False only when the provider refuses the key. Any other failure throws, and no message holds the key. */
  checkKey?(key: string, signal: AbortSignal): Promise<boolean>;
  /* Security: The headers that sign a request with this key. With `refused`, Paws can pass an agent's own requests on. */
  keyHeaders?(protocol: InferenceProtocol, key: string): Readonly<Record<string, string>>;
  /* Security: Names the field or tool that this provider may not get, or null. Paws checks the model and what each format may hold by itself. */
  refused?(protocol: InferenceProtocol, body: Readonly<Record<string, unknown>>): string | null;
  // Invariant: Needs no key, and leaves out entries that pick another model per request.
  readonly catalogProvider?: string;
  models?(
    signal: AbortSignal,
    catalog?: readonly CatalogModel[],
  ): Promise<readonly InferenceModel[]>;
}

export type KeyProvider = InferenceProvider &
  Required<Pick<InferenceProvider, "key" | "endpoints" | "checkKey" | "models">>;
