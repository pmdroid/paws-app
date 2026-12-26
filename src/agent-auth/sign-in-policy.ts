import type { Q } from "../db";
import { builtinAgentProviders, type AgentProvider } from "../plugins";

export function createSignInPolicy(
  plugin: (id: string) => AgentProvider | undefined,
): NonNullable<Q["signInPolicy"]> {
  const builtins = new Map(builtinAgentProviders().map((p) => [p.definition.name, p]));
  return (agent, id, billing) => {
    const provider = builtins.get(agent) ?? plugin(agent);
    if (!provider || provider.definition.name !== agent) return undefined;
    const methods = provider.signIns.filter((m) => m.billing === billing);
    const method =
      id === null
        ? methods.length === 1
          ? methods[0]
          : undefined
        : methods.find((m) => m.id === id);
    if (!method) return undefined;
    return {
      renewable: method.kind === "device" || method.kind === "browser",
      quotaRecheckMs: method.kind === "browser" ? method.quotaRecheckMs : undefined,
    };
  };
}
