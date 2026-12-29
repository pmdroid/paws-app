import type { Q } from "../db";
import type { AgentWithSignIns } from "../plugins";

export function createSignInFacts(
  find: (id: string) => AgentWithSignIns | undefined,
): NonNullable<Q["signIns"]> {
  return (agent) => {
    const provider = find(agent);
    if (!provider || provider.definition.name !== agent) return undefined;
    return provider.signIns.map((method) => {
      const { id, kind, provider: from } = method;
      const renewable = kind === "device" || kind === "browser";
      if (kind !== "browser") return { id, provider: from, renewable };
      const { label, models, neededSetting, quotaRecheckMs } = method;
      return { id, provider: from, renewable, label, models, neededSetting, quotaRecheckMs };
    });
  };
}
