import { DEFAULT_IGNORED_COMMENT_BOTS } from "./merge";
import type { RepositoryConfig, RepositoryRulecheck, RepositoryVm } from "./parse";
import type { RepositoryConfigReader } from "./read";

export function repositoryManualMerge(
  file: RepositoryConfig,
  projectId: string | null | undefined,
): "manual" | "automatic" | "unknown" {
  if (file.error && !file.missing) return "unknown";
  const policy = file.merge?.manualMergeOnly;
  if (typeof policy === "object" && projectId === undefined) return "unknown";
  return policy === true || (projectId && policy?.linearProjects.includes(projectId.toLowerCase()))
    ? "manual"
    : "automatic";
}

type RuleMode = NonNullable<RepositoryRulecheck["mode"]>;
type SettingSource = "paws.yaml" | "default";

export async function repositoryDescriptionLine(
  repository: string,
  saved?: string,
  readConfig?: RepositoryConfigReader,
) {
  const text = (await readConfig?.(repository))?.description ?? saved;
  return text ? `${repository}: ${text.replace(/\s*[\r\n]+\s*/g, " ")}` : repository;
}

function resolve<T>(file: T | undefined, fallback: T): { value: T; source: SettingSource } {
  return {
    value: file ?? fallback,
    source: file !== undefined ? "paws.yaml" : "default",
  };
}

export function resolveRepositoryVmSettings(file: RepositoryVm & { error?: string }) {
  const vm = file.error === undefined ? file : undefined;
  return {
    maxCpus: vm?.max?.cpus ?? null,
    maxMemoryGb: vm?.max?.memory_gb ?? null,
    pinnedCpus: vm?.pinned?.cpus ?? null,
    pinnedMemoryGb: vm?.pinned?.memory_gb ?? null,
  };
}

export function resolveRepositorySettings(file: RepositoryConfig | undefined) {
  const config = file?.error === undefined ? file : undefined;
  return {
    ruleMode: resolve<RuleMode>(config?.rulecheck?.mode, "shadow"),
    closeoutTest: resolve<"runner" | "ci">(config?.closeout?.test, "runner"),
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
