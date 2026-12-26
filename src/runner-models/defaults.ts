import { z } from "zod";
import { journalCaught } from "../journal";
import type { AgentModel, AgentProvider } from "../plugins";

type DefaultModels = {
  models: string[];
  efforts: string[];
  defaultModel: string | null;
};

export const MODELS_DEV_URL = "https://models.dev/api.json";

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

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

export type OpenRouterModel = { id: string; name: string; longContext: boolean };

const OpenRouterSchema = z.object({
  data: z.array(
    z.looseObject({
      id: z.string().min(1),
      name: z.string().optional(),
      context_length: z.number().nullish(),
      supported_parameters: z.array(z.string()).nullish(),
    }),
  ),
});

function contextLabel(tokens: number): string {
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}K`;
  return `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

export function openRouterModels(document: unknown): OpenRouterModel[] {
  return OpenRouterSchema.parse(document)
    .data.filter((model) => model.supported_parameters?.includes("tools"))
    .map(({ id, name, context_length: context }) => ({
      id: `openrouter/${id}`,
      name: context ? `${name ?? id} · ${contextLabel(context)} context` : (name ?? id),
      longContext: (context ?? 0) >= 1_000_000,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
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
