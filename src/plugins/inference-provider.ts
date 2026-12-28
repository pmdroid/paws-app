import { INFERENCE_PROTOCOLS, isInferenceAddress } from "../core";
import type { InferenceProvider } from "./api";
import { optionTextProblem } from "./option-text";

const protocols: readonly string[] = INFERENCE_PROTOCOLS;

/* Security: Keys go to these addresses, so each is checked before the plugin starts. */
export function inferenceProviderProblem({
  endpoints,
  key,
}: Pick<InferenceProvider, "endpoints" | "key">) {
  const entries = Object.entries(endpoints);
  if (!entries.length) return "The provider names no address.";
  for (const [protocol, address] of entries) {
    if (!protocols.includes(protocol))
      return `The provider names a format that Paws doesn't know: ${protocol}.`;
    if (!isInferenceAddress(address))
      return `The provider's address for ${protocol} must start with https:// and have no user name, query, fragment or slash at its end.`;
  }
  const problem = optionTextProblem(key);
  return problem && `The provider's key ${problem}.`;
}
