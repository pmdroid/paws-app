import { z } from "zod";
import { journalCaught } from "../journal";
import type { AgentModel, AgentProvider } from "../plugins";

type DefaultModels = {
  models: string[];
  efforts: string[];
  defaultModel: string | null;
};

const ModelsDevSchema = z.record(
  z.string(),
  z.looseObject({ models: z.record(z.string(), z.looseObject({ id: z.string() })).optional() }),
);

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

export function modelsDevAdditions(document: unknown, agents: readonly AgentProvider[]) {
  const providers = ModelsDevSchema.parse(document);
  return new Map(
    agents.flatMap(({ definition, modelsDev }) =>
      modelsDev
        ? [
            [
              definition.name,
              Object.values(providers[modelsDev.provider]?.models ?? {})
                .map(({ id }) => id)
                .filter((id) => id.startsWith(modelsDev.prefix)),
            ] as const,
          ]
        : [],
    ),
  );
}
