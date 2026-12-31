import type { PlacementAccount } from "../runner-placement";
import { InferenceRouteSchema, type RunnerProfile } from "../runner-protocol";

export function commandAccount(account: PlacementAccount | undefined, profile: RunnerProfile) {
  if (!account?.named) return {};
  const { accountId, bindingId, route } = account;
  if (!route) return { account: { accountId, bindingId } };
  const signed = InferenceRouteSchema.parse({ ...route, accountId, agent: profile.agent });
  return { account: { accountId, bindingId, route: signed } };
}

/* Why: The signed route names the provider, so a command's profile stays as every runner reads it. */
export function commandProfile({ agent, model, effort }: RunnerProfile): RunnerProfile {
  return { agent, model: model ?? null, ...(effort !== undefined ? { effort } : {}) };
}
