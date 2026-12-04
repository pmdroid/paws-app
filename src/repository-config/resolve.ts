import { profileSchema, type AgentProfile } from "../config";
import type { RepositoryConfig, RepositoryRules } from "./parse";

type RuleMode = NonNullable<RepositoryRules["mode"]>;
type SettingSource = "paws.yaml" | "dashboard" | "default";

type AgentSettings = {
  allowedAgents: string[] | null;
  allowedModels: Record<string, string[]> | null;
  maxEffort: Record<string, string> | null;
  reviewer: AgentProfile | null;
};

function resolve<T>(
  file: T | undefined,
  saved: T | null | undefined,
  fallback: T,
): { value: T; source: SettingSource } {
  return {
    value: file ?? saved ?? fallback,
    source: file !== undefined ? "paws.yaml" : saved != null ? "dashboard" : "default",
  };
}

const forEachAgent = <T>(value: T | undefined): Record<string, T> | undefined =>
  value === undefined
    ? undefined
    : Object.fromEntries(profileSchema.shape.agent.options.map((agent) => [agent, value]));

export function resolveRepositorySettings(
  file: RepositoryConfig | undefined,
  stored: { ruleMode?: RuleMode; agents?: AgentSettings | null },
) {
  const config = file?.error === undefined ? file : undefined;
  const agents = config?.agents;
  const saved = stored.agents;
  const allowedAgents = resolve(agents?.allowed, saved?.allowedAgents, null);
  const allowedModels = resolve(forEachAgent(agents?.models), saved?.allowedModels, null);
  const maxEffort = resolve(forEachAgent(agents?.max_effort), saved?.maxEffort, null);
  const reviewer = resolve(agents?.reviewer, saved?.reviewer, null);
  return {
    ruleMode: resolve<RuleMode>(config?.rules?.mode, stored.ruleMode, "shadow"),
    agents: {
      allowedAgents: allowedAgents.value,
      allowedModels: allowedModels.value,
      maxEffort: maxEffort.value,
      reviewer: reviewer.value,
    },
    agentSources: {
      allowedAgents: allowedAgents.source,
      allowedModels: allowedModels.source,
      maxEffort: maxEffort.source,
      reviewer: reviewer.source,
    },
  };
}
