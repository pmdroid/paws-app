import type { Q } from "../db";
import type { AgentProvider } from "../plugins";

export function createSignInPolicy(
  find: (id: string) => AgentProvider | undefined,
): NonNullable<Q["signInPolicy"]> {
  return (agent, id, billing) => {
    const provider = find(agent);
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
