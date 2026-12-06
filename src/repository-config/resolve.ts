import { DEFAULT_IGNORED_COMMENT_BOTS } from "../config";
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

export function resolveRepositorySettings(
  file: RepositoryConfig | undefined,
  stored: { ruleMode?: RuleMode } = {},
) {
  const config = file?.error === undefined ? file : undefined;
  return {
    ruleMode: resolve<RuleMode>(config?.rulecheck?.mode, stored.ruleMode, "shadow"),
    closeoutTest: resolve<"runner" | "ci">(config?.closeout?.test, undefined, "runner"),
    agents: { reviewer: config?.agents?.reviewer ?? null },
  };
}

/** The repository's `merge` section from `.agents/paws.yaml`, with defaults for omitted keys. */
export function resolveRepositoryMergeSettings(file: RepositoryConfig | undefined) {
  const merge = file?.error === undefined ? file?.merge : undefined;
  return {
    packages: merge?.packages ?? [],
    parallelFiles: merge?.parallelFiles ?? [],
    highRiskPaths: merge?.highRiskPaths ?? [],
    reviewApps: merge?.reviewApps ?? [],
    ignoreCommentBots: merge?.ignoreCommentBots ?? [...DEFAULT_IGNORED_COMMENT_BOTS],
    ignoreCommentMarkers: merge?.ignoreCommentMarkers ?? [],
    suggestedFindings: merge?.suggestedFindings ?? ("next_turn" as const),
  };
}
