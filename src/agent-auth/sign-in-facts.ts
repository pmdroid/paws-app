import type { Q } from "../db";
import type { AgentProvider } from "../plugins";

export function createSignInFacts(
  find: (id: string) => AgentProvider | undefined,
): NonNullable<Q["signIns"]> {
  return (agent) => {
    const provider = find(agent);
    if (!provider || provider.definition.name !== agent) return undefined;
    return provider.signIns.map((method) => {
      const { id, billing, kind } = method;
      const renewable = kind === "device" || kind === "browser";
      if (kind !== "browser") return { id, billing, renewable };
      const { label, models, neededSetting, quotaRecheckMs } = method;
      return { id, billing, renewable, label, models, neededSetting, quotaRecheckMs };
    });
  };
}
