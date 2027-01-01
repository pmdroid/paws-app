import { BUILT_IN_HIGH_RISK_GLOBS } from "../core";
import { DEFAULT_IGNORED_COMMENT_BOTS } from "./merge";
import type { RepositoryConfig, RepositoryRulecheck, RepositoryVm } from "./parse";
import type { RepositoryConfigReader } from "./read";

type RuleMode = NonNullable<RepositoryRulecheck["mode"]>;
type SettingSource = "paws.yaml" | "default";

export async function repositoryDescriptionLine(
  repository: string,
  readConfig?: RepositoryConfigReader,
) {
  const text = (await readConfig?.(repository))?.description;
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

    agents: { reviewer: config?.agents?.reviewer ?? null },
  };
}

export function resolveRepositoryMergeSettings(file: RepositoryConfig | undefined) {
  const merge = file?.error === undefined ? file?.merge : undefined;
  return {
    ...(merge?.readyForReview ? { readyForReview: merge.readyForReview } : {}),
    packages: merge?.packages ?? [],
    parallelFiles: merge?.parallelFiles ?? [],
    highRiskPaths: merge?.highRiskPaths ?? [],
    // Security: A missing or unreadable file asks a person about every folder.
    ruleFilesForPerson: BUILT_IN_HIGH_RISK_GLOBS.filter(
      (glob) => merge?.ruleFiles?.[glob] !== "checks",
    ),
    reviewApps: merge?.reviewApps ?? [],
    ignoreCommentBots: merge?.ignoreCommentBots ?? [...DEFAULT_IGNORED_COMMENT_BOTS],
    ignoreCommentMarkers: merge?.ignoreCommentMarkers ?? [],
    suggestedFindings: merge?.suggestedFindings ?? ("next_turn" as const),
    commentWait: commentWait(merge?.commentQuietSeconds, merge?.commentMaxWaitSeconds),
  };
}

export type CommentWait = { quietSeconds: number; maxWaitSeconds: number };
export const DEFAULT_COMMENT_WAIT: CommentWait = { quietSeconds: 60, maxWaitSeconds: 300 };

function commentWait(quiet: number | undefined, max: number | undefined): CommentWait {
  const quietSeconds = quiet ?? DEFAULT_COMMENT_WAIT.quietSeconds;
  return {
    quietSeconds,
    maxWaitSeconds: Math.max(max ?? DEFAULT_COMMENT_WAIT.maxWaitSeconds, quietSeconds),
  };
}

export type SplitSettings = { enabled: boolean; maxSubIssues: number; approvalsBeforeAuto: number };
export const DEFAULT_SPLIT_SETTINGS: SplitSettings = {
  enabled: true,
  maxSubIssues: 2,
  approvalsBeforeAuto: 2,
};

export function resolveRepositorySplitSettings(file: RepositoryConfig | undefined): SplitSettings {
  const splits = file?.error === undefined ? file?.splits : undefined;
  return {
    enabled: splits?.enabled ?? DEFAULT_SPLIT_SETTINGS.enabled,
    maxSubIssues: splits?.max_sub_issues ?? DEFAULT_SPLIT_SETTINGS.maxSubIssues,
    approvalsBeforeAuto:
      splits?.approvals_before_auto ?? DEFAULT_SPLIT_SETTINGS.approvalsBeforeAuto,
  };
}
