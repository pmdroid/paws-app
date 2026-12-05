import { profileSchema } from "../config";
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
  stored: { ruleMode?: RuleMode } = {},
) {
  const config = file?.error === undefined ? file : undefined;
  const agents = config?.agents;
  return {
    ruleMode: resolve<RuleMode>(
      config?.rulecheck?.mode ?? config?.rules?.mode,
      stored.ruleMode,
      "shadow",
    ),
    closeoutTest: resolve<"runner" | "ci">(config?.closeout?.test, undefined, "runner"),
    agents: {
      allowedAgents: agents?.allowed ?? null,
      allowedModels: forEachAgent(agents?.models) ?? null,
      maxEffort: forEachAgent(agents?.max_effort) ?? null,
      reviewer: agents?.reviewer ?? null,
    },
  };
}

export type RepositoryAgentLimits = Omit<
  ReturnType<typeof resolveRepositorySettings>["agents"],
  "reviewer"
>;
