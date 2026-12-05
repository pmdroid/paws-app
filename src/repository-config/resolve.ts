import { profileSchema, type AgentProfile } from "../config";
import type { RepositoryConfig, RepositoryRulecheck, RepositoryVm } from "./parse";
import type { RepositoryConfigReader } from "./read";

type RuleMode = NonNullable<RepositoryRulecheck["mode"]>;
type SettingSource = "paws.yaml" | "dashboard" | "default";

export function resolveRepositoryDescription(config?: RepositoryConfig) {
  const text = config?.description;
  return text === undefined ? undefined : { text, source: "paws.yaml" as const, updatedAt: null };
}

export async function repositoryDescriptionLine(
  repository: string,
  saved?: string,
  readConfig?: RepositoryConfigReader,
) {
  const text = (await readConfig?.(repository))?.description ?? saved;
  return text ? `${repository}: ${text.replace(/\s*[\r\n]+\s*/g, " ")}` : repository;
}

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

export function resolveRepositoryVmSettings(
  file: RepositoryVm & { error?: string },
  saved?: Record<"maxCpus" | "maxMemoryGb" | "pinnedCpus" | "pinnedMemoryGb", number | null>,
) {
  const vm = file.error === undefined ? file : undefined;
  const maxCpus = resolve(vm?.max?.cpus, saved?.maxCpus, null);
  const maxMemoryGb = resolve(vm?.max?.memory_gb, saved?.maxMemoryGb, null);
  const pinnedCpus = resolve(vm?.pinned?.cpus, saved?.pinnedCpus, null);
  const pinnedMemoryGb = resolve(vm?.pinned?.memory_gb, saved?.pinnedMemoryGb, null);
  return {
    values: {
      maxCpus: maxCpus.value,
      maxMemoryGb: maxMemoryGb.value,
      pinnedCpus: pinnedCpus.value,
      pinnedMemoryGb: pinnedMemoryGb.value,
    },
    source: {
      maxCpus: maxCpus.source,
      maxMemoryGb: maxMemoryGb.source,
      pinnedCpus: pinnedCpus.source,
      pinnedMemoryGb: pinnedMemoryGb.source,
    },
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
    ruleMode: resolve<RuleMode>(
      config?.rulecheck?.mode ?? config?.rules?.mode,
      stored.ruleMode,
      "shadow",
    ),
    closeoutTest: resolve<"runner" | "ci">(config?.closeout?.test, undefined, "runner"),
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
