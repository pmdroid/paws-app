import { journalCaught } from "../journal";
import type { AgentModel, AgentProvider, CatalogSnapshot } from "../plugins";

type DefaultModels = {
  models: string[];
  efforts: string[];
  defaultModel: string | null;
};

export function defaultModels(
  provider: AgentProvider,
  added: readonly string[] = [],
): DefaultModels | null {
  let models: readonly AgentModel[] = [];
  try {
    models = provider.models?.() ?? [];
  } catch (error) {
    // Why: One plugin whose models fail must not hide the choices of the other agents.
    journalCaught(error, "runner-models.defaultModels", null);
  }
  if (!models.length) return null;
  return {
    models: [...new Set([...models.map(({ id }) => id), ...added])],
    efforts: [...models[0]!.efforts],
    defaultModel: models.find((model) => model.default)?.id ?? null,
  };
}

export function catalogAdditions(snapshot: CatalogSnapshot, agents: readonly AgentProvider[]) {
  const additions = new Map<string, string[]>();
  for (const { definition, modelsDev } of agents) {
    if (!modelsDev) continue;
    const listings = snapshot.get(modelsDev.provider);
    // Why: An omitted or broken provider must not erase its last good suggestions.
    if (!listings) continue;
    additions.set(
      definition.name,
      [...listings.values()]
        .filter(({ id, status }) => status !== "deprecated" && id.startsWith(modelsDev.prefix))
        .map(({ id }) => id),
    );
  }
  return additions;
}
