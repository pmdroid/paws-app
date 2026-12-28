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
