import { z } from "zod";
import { BUNDLED_AGENT_EFFORTS } from "../config";

export type BundledAgent = "claude" | "codex" | "grok";
export type BundledList = Record<BundledAgent, string[]>;

export const BUNDLED_MODELS: Record<
  BundledAgent,
  { models: string[]; efforts: string[]; defaultModel: string }
> = {
  claude: {
    models: ["opus", "fable", "sonnet", "haiku"],
    efforts: BUNDLED_AGENT_EFFORTS.claude,
    defaultModel: "fable",
  },
  codex: {
    models: [
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ],
    efforts: BUNDLED_AGENT_EFFORTS.codex,
    defaultModel: "gpt-6.1-sol",
  },
  grok: {
    models: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"],
    efforts: BUNDLED_AGENT_EFFORTS.grok,
    defaultModel: "grok-4.7",
  },
};

export const MODELS_DEV_URL = "https://models.dev/api.json";

const sources: Array<{ agent: BundledAgent; provider: string; prefix: string }> = [
  { agent: "claude", provider: "anthropic", prefix: "claude-" },
  { agent: "codex", provider: "openai", prefix: "gpt-" },
  { agent: "grok", provider: "xai", prefix: "grok-" },
];

const ModelsDevSchema = z.record(
  z.string(),
  z.looseObject({ models: z.record(z.string(), z.looseObject({ id: z.string() })).optional() }),
);

export function bundledList(): BundledList {
  return {
    claude: [...BUNDLED_MODELS.claude.models],
    codex: [...BUNDLED_MODELS.codex.models],
    grok: [...BUNDLED_MODELS.grok.models],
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

export function mergeModelsDev(document: unknown): BundledList {
  const providers = ModelsDevSchema.parse(document);
  const list = bundledList();
  for (const { agent, provider, prefix } of sources)
    for (const { id } of Object.values(providers[provider]?.models ?? {}))
      if (id.startsWith(prefix) && !list[agent].includes(id)) list[agent].push(id);
  return list;
}
