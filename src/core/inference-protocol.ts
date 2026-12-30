/* Why: Plugins and the runner's messages both name these formats, and the runner loads no plugin code. */
export const INFERENCE_PROTOCOLS = [
  "anthropic-messages",
  "openai-responses",
  "openai-chat",
] as const;
export type InferenceProtocol = (typeof INFERENCE_PROTOCOLS)[number];

/* Security: A key goes to this address, so it can't name a user, carry a query or leave https.
 * It has no slash at its end, because each agent adds its own path.
 */
export function isInferenceAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    /^https:\/\/[^\s?#@\\]*[^\s?#@\\/]$/.test(value) &&
    URL.canParse(value)
  );
}

/* Security: A helper gets one authenticated POST to its declared route, never the workspace key. */
export type HelperPost = (
  body: string,
  auth: "bearer" | "x-api-key",
  headers?: Readonly<Record<string, string>>,
) => Promise<Response>;
export type HelperFailure =
  | "refused"
  | "used-up"
  | "context-limit"
  | "model"
  | "retry"
  | "unavailable";
export type HelperReply<T> = { value: T; tokens?: number } | { reason: HelperFailure };
export type HelperOperation<Input, Output> = (
  input: Readonly<Input & { model: string; signal: AbortSignal }>,
  post: HelperPost,
) => Promise<HelperReply<Output>>;
export type GenerateHelper = HelperOperation<
  { prompt: string; maxOutputTokens: number; schema?: Record<string, unknown> },
  string
>;
type HelperRoute = Readonly<{ format: InferenceProtocol; path: string }>;
export type InferenceHelpers = Readonly<{
  // Invariant: A text route applies only to catalogue models supporting its format.
  text: readonly (HelperRoute & { generate: GenerateHelper })[];
  embeddings?: HelperRoute & {
    models: readonly { id: string; dimensions: number }[];
    embed: HelperOperation<
      { texts: readonly string[] },
      readonly { index: number; vector: number[] }[]
    >;
  };
}>;

export function validInferenceHelpers(
  endpoints: Readonly<Partial<Record<InferenceProtocol, string>>>,
  helpers: InferenceHelpers,
): boolean {
  const valid = (route: HelperRoute) =>
    route &&
    INFERENCE_PROTOCOLS.includes(route.format) &&
    isInferenceAddress(endpoints[route.format]) &&
    typeof route.path === "string" &&
    route.path.length <= 240 &&
    /^\/[a-zA-Z0-9_:-]+(?:\/[a-zA-Z0-9_:-]+)*$/.test(route.path);
  const { text, embeddings } = helpers;
  if (
    !Array.isArray(text) ||
    !text.length ||
    text.length > INFERENCE_PROTOCOLS.length ||
    !text.every((route) => valid(route) && typeof route.generate === "function") ||
    new Set(text.map((route) => route.format)).size !== text.length
  )
    return false;
  if (embeddings === undefined) return true;
  if (!valid(embeddings) || typeof embeddings.embed !== "function") return false;
  const { models } = embeddings;
  return (
    Array.isArray(models) &&
    models.length > 0 &&
    models.length <= 128 &&
    models.every(
      (model) =>
        model &&
        typeof model.id === "string" &&
        /^\S{1,200}$/.test(model.id) &&
        Number.isSafeInteger(model.dimensions) &&
        model.dimensions > 0,
    ) &&
    new Set(models.map((model) => model.id)).size === models.length
  );
}
