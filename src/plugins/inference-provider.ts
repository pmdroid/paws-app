import { INFERENCE_PROTOCOLS, isInferenceAddress, validInferenceHelpers } from "../core";
import type { InferenceProvider, KeyProvider, ProviderSignIn } from "./api";
import { optionTextProblem } from "./option-text";

const protocols: readonly string[] = INFERENCE_PROTOCOLS;

export const takesKey = (provider: InferenceProvider): provider is KeyProvider =>
  provider.key !== undefined;

/* Security: Keys go to these addresses, so each is checked before the plugin starts. */
export function inferenceProviderProblem(
  provider: Pick<
    InferenceProvider,
    | "definition"
    | "endpoints"
    | "key"
    | "checkKey"
    | "models"
    | "signIns"
    | "helpers"
    | "keyHeaders"
    | "refused"
  >,
) {
  const { endpoints, key, checkKey, models, signIns = [] } = provider;
  if (!key && !signIns.length) return "The provider has no plan login and takes no API key.";
  if ([key, endpoints, checkKey, models].some((part) => !part !== !key))
    return "The provider has only some of the parts that an API key needs.";
  if (!provider.keyHeaders !== !provider.refused || (provider.keyHeaders && !key))
    return "The provider has only some of the parts that passing an agent's requests on needs.";
  if (
    provider.helpers !== undefined &&
    (!key || !provider.helpers || !validInferenceHelpers(endpoints!, provider.helpers))
  )
    return "The provider's helper routes or model declarations are invalid.";
  const problem = key ? keyProblem(key, endpoints!) : null;
  return problem ?? signInsProblem(signIns, provider.definition.settings?.schema);
}

function keyProblem(key: KeyProvider["key"], endpoints: KeyProvider["endpoints"]) {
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

function signInsProblem(
  signIns: readonly ProviderSignIn[],
  schema: Readonly<Record<string, unknown>> | undefined,
) {
  const seen = new Set<string>();
  const properties = schema?.properties as Record<string, { type?: unknown }> | undefined;
  for (const method of signIns) {
    const name = `Sign-in "${method.id}"`;
    if (![method.id, method.agent].every((id) => /^[a-z][a-z0-9-]{0,63}$/.test(id)))
      return `${name} has an invalid ID or names no agent.`;
    const key = `${method.agent}:${method.id}`;
    if (seen.has(key)) return `${name} is there twice.`;
    seen.add(key);
    const problem = optionTextProblem(method);
    if (problem) return `${name} ${problem}.`;
    if (method.kind !== "browser") continue;
    const { models, neededSetting, quotaRecheckMs } = method;
    if (
      quotaRecheckMs !== undefined &&
      (!Number.isSafeInteger(quotaRecheckMs) ||
        quotaRecheckMs < 60_000 ||
        quotaRecheckMs > 86_400_000)
    )
      return `${name} has an invalid quota recheck interval.`;
    if (models?.some((model) => !model.trim())) return `${name} names an empty model.`;
    if (neededSetting !== undefined && properties?.[neededSetting]?.type !== "boolean")
      return `${name} needs a boolean setting.`;
  }
  return null;
}
